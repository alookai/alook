"use client"

import type { CSSProperties, MouseEvent } from "react"
import { flushSync } from "react-dom"
import { Monitor, Moon, Sun } from "@/components/icons/lucide"
import { useTheme } from "next-themes"
import { Card } from "@/components/ui/card"
import { FieldLegend, FieldSet } from "@/components/ui/field"
import { Label } from "@/components/ui/label"
import { Separator } from "@/components/ui/separator"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useOptionalCurrentUserId } from "@/contexts/community/current-user"
import { useMessageChainFoldPreference } from "@/hooks/community/use-message-chain-fold-preference"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useTextScale } from "@/hooks/use-text-scale"
import { tid } from "@/lib/community/testids"
import {
  triggerThemeSwitchTransitionGuard,
  usePersonalAppearance,
  type GlobalServerThemePolicy,
  type PersonalPalettePresetId,
  type PersonalStylePack,
} from "@/lib/theme/personal-appearance"
import {
  PERSONAL_PALETTE_SPECIMENS,
  getPresetSwatchColors,
  updatePersonalAppearance,
} from "@/lib/theme/personal-appearance-compiler"
import type { ThemeMode, ThemePackSwatchSpec } from "@/lib/theme/registry"
import type { TextScaleId } from "@/lib/theme/text-scale"
import { cn } from "@/lib/utils"
import { ThemePackSwatch } from "./server-settings-theme"
import styles from "./appearance-settings.module.css"

const THEME_OPTIONS = [
  { value: "system", label: "System", icon: Monitor },
  { value: "light", label: "Light", icon: Sun },
  { value: "dark", label: "Dark", icon: Moon },
] as const

const STYLE_OPTIONS: readonly {
  readonly id: PersonalStylePack
  readonly label: string
}[] = [
  { id: "technostalgia", label: "Technostalgia" },
  { id: "clean-warm", label: "Clean Warm" },
] as const

const SERVER_POLICY_OPTIONS: readonly {
  readonly id: GlobalServerThemePolicy
  readonly label: string
}[] = [
  { id: "follow", label: "Follow" },
  { id: "accent-only", label: "Accent" },
  { id: "personal-only", label: "Personal" },
] as const

const TEXT_SCALE_PX: Readonly<Record<TextScaleId, number>> = {
  compact: 11.5,
  default: 12.5,
  large: 14,
  xlarge: 15.5,
}

function buildModeSwatchSpec(
  preset: PersonalPalettePresetId,
  mode: ThemeMode,
  stylePack: PersonalStylePack,
): ThemePackSwatchSpec {
  const colors = getPresetSwatchColors(preset, mode, stylePack)
  const dark = mode === "dark"
  const ink = (alpha: number) => (dark ? `rgb(255 255 255 / ${alpha}%)` : `rgb(42 35 28 / ${alpha}%)`)
  return {
    bg: colors.surfaceBase,
    border: `1px solid ${ink(dark ? 14 : 15)}`,
    barBg: colors.surfaceSelected,
    barBorder: `1px solid ${ink(dark ? 10 : 9)}`,
    barJustify: "start",
    dots: [{ color: colors.primary }, { color: ink(22) }],
    active: colors.primary,
    muted: ink(15),
    linePrimary: ink(dark ? 54 : 44),
    lineSecondary: ink(22),
    cta: colors.primary,
    ctaRadius: stylePack === "clean-warm" ? "999px" : "3px",
    ...(stylePack === "technostalgia"
      ? { ctaShadow: dark ? "0 1.5px 0 rgb(0 0 0 / 55%)" : "0 1.5px 0 rgb(0 0 0 / 26%)" }
      : {}),
  }
}

function runThemeRippleTransition(
  next: "system" | "light" | "dark",
  event: MouseEvent<HTMLButtonElement>,
  setTheme: (theme: string) => void,
) {
  const prefersReducedMotion =
    typeof window !== "undefined"
    && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches

  if (
    typeof document === "undefined"
    || typeof document.startViewTransition !== "function"
    || prefersReducedMotion
  ) {
    triggerThemeSwitchTransitionGuard()
    setTheme(next)
    return
  }

  let x = event.clientX
  let y = event.clientY
  if (x === 0 && y === 0) {
    const rect = event.currentTarget.getBoundingClientRect()
    x = rect.left + rect.width / 2
    y = rect.top + rect.height / 2
  }
  const maxR = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  )

  const transition = document.startViewTransition(() => {
    triggerThemeSwitchTransitionGuard()
    flushSync(() => {
      setTheme(next)
    })
  })
  transition.ready
    .then(() => {
      document.documentElement.animate?.(
        {
          clipPath: [
            `circle(0px at ${x}px ${y}px)`,
            `circle(${maxR}px at ${x}px ${y}px)`,
          ],
        },
        {
          duration: 420,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          pseudoElement: "::view-transition-new(root)",
        },
      )
    })
    .catch(() => {})
}

export function AppearanceSettings() {
  const { theme, setTheme } = useTheme()
  const currentUserId = useOptionalCurrentUserId()
  const { scaleId, setScaleId, options: textScaleOptions } = useTextScale()
  const { enabled: hideIntermediateReplies, setEnabled: setHideIntermediateReplies } = useMessageChainFoldPreference(currentUserId)
  const personal = usePersonalAppearance()
  const mounted = useHydratedClient()
  const active = mounted ? (theme ?? "system") : undefined
  const activeStyle = mounted ? personal.stylePack : "technostalgia"
  const activePreset = mounted ? personal.preset : "cobalt"
  const activeServerPolicy = mounted ? personal.serverPolicy : "follow"
  const activeScaleId: TextScaleId = mounted ? scaleId : "default"
  const activeFold = mounted ? hideIntermediateReplies : true

  const lightSwatch = buildModeSwatchSpec(activePreset, "light", activeStyle)
  const darkSwatch = buildModeSwatchSpec(activePreset, "dark", activeStyle)

  return (
    <div className="flex flex-col gap-5">
      {/* 1. Theme — 3 Mode tiles reusing shared ThemePackSwatch (System 50/50 split | Light | Dark) */}
      <FieldSet className="min-w-0 gap-2">
        <FieldLegend variant="label" className="mb-1 text-xs font-normal text-muted-foreground">
          Theme
        </FieldLegend>
        <div className={styles.modeGrid}>
          {THEME_OPTIONS.map(({ value, label, icon: Icon }) => (
            <button
              key={value}
              type="button"
              aria-pressed={active === value}
              onClick={(event) => {
                if (value === active) return
                runThemeRippleTransition(value, event, setTheme)
              }}
              className={cn(
                styles.tileCard,
                "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
              )}
            >
              {value === "system" ? (
                <ThemePackSwatch swatch={lightSwatch} splitRight={darkSwatch} />
              ) : (
                <ThemePackSwatch swatch={value === "light" ? lightSwatch : darkSwatch} />
              )}
              <span className={styles.modeLabel}>
                <Icon aria-hidden="true" className="size-3.5" />
                <span>{label}</span>
              </span>
            </button>
          ))}
        </div>
      </FieldSet>

      {/* 2. Palette — 6 dual-orb OKLCH cards */}
      <FieldSet className="min-w-0 gap-2">
        <FieldLegend variant="label" className="mb-1 text-xs font-normal text-muted-foreground">
          Palette
        </FieldLegend>
        <div role="radiogroup" aria-label="Color palette" className={styles.paletteGrid}>
          {PERSONAL_PALETTE_SPECIMENS.map((specimen) => {
            const selected = activePreset === specimen.id
            const lightColors = getPresetSwatchColors(specimen.id, "light", activeStyle)
            const darkColors = getPresetSwatchColors(specimen.id, "dark", activeStyle)
            const orbVars = {
              "--orb-light": lightColors.primary,
              "--orb-dark": darkColors.primary,
            } as CSSProperties
            return (
              <button
                key={specimen.id}
                type="button"
                role="radio"
                aria-checked={selected}
                data-testid={tid.appearancePresetOption(specimen.id)}
                onClick={() => {
                  if (selected) return
                  updatePersonalAppearance({ preset: specimen.id })
                }}
                style={orbVars}
                className={cn(
                  styles.tileCard,
                  styles.paletteCard,
                  "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                )}
              >
                <span aria-hidden="true" className={styles.orbPair}>
                  <span className={cn(styles.orb, styles.orbLight)} />
                  <span className={cn(styles.orb, styles.orbDark)} />
                </span>
                <span className={styles.paletteName}>{specimen.label}</span>
              </button>
            )
          })}
        </div>
      </FieldSet>

      {/* 3. Settings Form — reused @/components/ui Card, Separator, Label, Switch, Tabs */}
      <Card className="gap-0 bg-card/40 py-0" data-slot="appearance-settings-group">
        <div className="flex min-h-13 flex-wrap items-center justify-between gap-3 px-4 py-2.5">
          <Label id="appearance-text-size-label">Text size</Label>
          <Tabs
            value={activeScaleId}
            onValueChange={(nextValue) => setScaleId(nextValue as TextScaleId)}
          >
            <TabsList
              aria-labelledby="appearance-text-size-label"
              className="group-data-horizontal/tabs:h-auto"
            >
              {textScaleOptions.map((option) => (
                <TabsTrigger
                  key={option.id}
                  value={option.id}
                  aria-label={option.label}
                  title={option.label}
                  style={{ fontSize: TEXT_SCALE_PX[option.id] }}
                  className="min-w-11 px-2 py-1 leading-none tabular-nums"
                >
                  {Math.round(option.factor * 100)}%
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>

        <Separator />

        <div className="flex min-h-13 flex-wrap items-center justify-between gap-3 px-4 py-2.5">
          <Label id="appearance-server-themes-label">Server themes</Label>
          <Tabs
            value={activeServerPolicy}
            onValueChange={(nextValue) =>
              updatePersonalAppearance({ serverPolicy: nextValue as GlobalServerThemePolicy })
            }
          >
            <TabsList
              aria-labelledby="appearance-server-themes-label"
              className="group-data-horizontal/tabs:h-auto"
            >
              {SERVER_POLICY_OPTIONS.map((option) => (
                <TabsTrigger
                  key={option.id}
                  value={option.id}
                  data-testid={tid.appearanceServerPolicyOption(option.id)}
                  className="px-2.5 py-1 text-xs"
                >
                  {option.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>

        <Separator />

        <div className="flex min-h-13 flex-wrap items-center justify-between gap-3 px-4 py-2.5">
          <Label id="appearance-style-label">Style</Label>
          <Tabs
            value={activeStyle}
            onValueChange={(nextValue) =>
              updatePersonalAppearance({ stylePack: nextValue as PersonalStylePack })
            }
          >
            <TabsList
              aria-labelledby="appearance-style-label"
              className="group-data-horizontal/tabs:h-auto"
            >
              {STYLE_OPTIONS.map((option) => (
                <TabsTrigger
                  key={option.id}
                  value={option.id}
                  data-testid={tid.appearanceStyleOption(option.id)}
                  className="px-2.5 py-1 text-xs"
                >
                  {option.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
      </Card>

      <Card className="gap-0 bg-card/40 py-0">
        <div className="flex min-h-13 items-center justify-between gap-4 px-4 py-2.5">
          <Label htmlFor="appearance-hide-intermediate-replies">Hide intermediate replies</Label>
          <Switch
            id="appearance-hide-intermediate-replies"
            data-testid={tid.appearanceMessageChainFold}
            aria-label="Hide intermediate replies"
            checked={activeFold}
            onCheckedChange={setHideIntermediateReplies}
          />
        </div>
      </Card>
    </div>
  )
}
