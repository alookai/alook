"use client"

import {
  community_settings_appearance_language_label,
} from "#paraglide/messages/community_settings_appearance_language_label"
import { community_settings_appearance_palette_aria } from "#paraglide/messages/community_settings_appearance_palette_aria"
import { community_settings_appearance_palette_label } from "#paraglide/messages/community_settings_appearance_palette_label"
import {
  community_settings_appearance_style_clean_warm,
} from "#paraglide/messages/community_settings_appearance_style_clean_warm"
import { community_settings_appearance_style_label } from "#paraglide/messages/community_settings_appearance_style_label"
import {
  community_settings_appearance_style_technostalgia,
} from "#paraglide/messages/community_settings_appearance_style_technostalgia"
import { community_settings_appearance_text_size_label } from "#paraglide/messages/community_settings_appearance_text_size_label"
import { community_settings_theme_label } from "#paraglide/messages/community_settings_theme_label"
import { community_settings_theme_mode_dark } from "#paraglide/messages/community_settings_theme_mode_dark"
import { community_settings_theme_mode_light } from "#paraglide/messages/community_settings_theme_mode_light"
import { community_settings_theme_mode_system } from "#paraglide/messages/community_settings_theme_mode_system"
import { tools_common_auto } from "#paraglide/messages/tools_common_auto"
import { memo, useSyncExternalStore, type CSSProperties } from "react"
import { flushSync } from "react-dom"
import { Monitor, Moon, Sun } from "@/components/icons/lucide"
import { useTheme } from "next-themes"
import { Card } from "@/components/ui/card"
import { FieldLegend, FieldSet } from "@/components/ui/field"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { useTextScale } from "@/hooks/use-text-scale"
import { tid } from "@/lib/community/testids"
import {
  LOCALE_ENDONYMS,
  applyLocalePreference,
  readStoredLocalePreference,
  subscribeLocalePreference,
  type LocalePreference,
} from "@/lib/i18n/locale"
import {
  usePersonalAppearance,
  type PersonalPalettePresetId,
  type PersonalStylePack,
} from "@/lib/theme/personal-appearance"
import {
  PERSONAL_PALETTE_SPECIMENS,
  getPresetSwatchColors,
  updatePersonalAppearance,
} from "@/lib/theme/personal-appearance-compiler"
import type { ThemeMode, ThemePackSwatchSpec } from "@/lib/theme/registry"
import { syncThemeColorToVisibleBackground } from "@/lib/theme/registry-core"
import {
  readCurrentRootThemeMode,
  resolveEffectiveThemeMode,
  runThemeRippleTransition,
} from "@/lib/theme/theme-ripple"
import type { TextScaleId } from "@/lib/theme/text-scale"
import { cn } from "@/lib/utils"
import { ThemePackSwatch } from "./server-settings-theme"
import styles from "./appearance-settings.module.css"

const THEME_OPTIONS = [
  { value: "system", getLabel: community_settings_theme_mode_system, icon: Monitor },
  { value: "light", getLabel: community_settings_theme_mode_light, icon: Sun },
  { value: "dark", getLabel: community_settings_theme_mode_dark, icon: Moon },
] as const

const STYLE_OPTIONS: readonly {
  readonly id: PersonalStylePack
  readonly getLabel: () => string
}[] = [
  { id: "technostalgia", getLabel: community_settings_appearance_style_technostalgia },
  { id: "clean-warm", getLabel: community_settings_appearance_style_clean_warm },
] as const

const LOCALE_OPTIONS: readonly LocalePreference[] = ["auto", "en", "zh-CN"] as const

function getServerLocalePreferenceSnapshot(): LocalePreference {
  return "auto"
}

function getLocaleOptionLabel(preference: LocalePreference): string {
  return preference === "auto" ? tools_common_auto() : LOCALE_ENDONYMS[preference]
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

function AppearanceThemeModeSection({
  mounted,
  activePreset,
  activeStyle,
}: {
  mounted: boolean
  activePreset: PersonalPalettePresetId
  activeStyle: PersonalStylePack
}) {
  const { theme, resolvedTheme, setTheme } = useTheme()
  const active = mounted ? (theme ?? "system") : undefined
  const lightSwatch = buildModeSwatchSpec(activePreset, "light", activeStyle)
  const darkSwatch = buildModeSwatchSpec(activePreset, "dark", activeStyle)

  return (
    <FieldSet className="min-w-0 space-y-2">
      <FieldLegend variant="label" className="mb-2 text-xs font-normal text-muted-foreground">
        {community_settings_theme_label()}
      </FieldLegend>
      <div className={styles.modeGrid}>
        {THEME_OPTIONS.map(({ value, getLabel, icon: Icon }) => (
          <button
            key={value}
            type="button"
            aria-pressed={active === value}
            onClick={(event) => {
              if (value === active) return
              const currentMode =
                resolvedTheme === "dark" || resolvedTheme === "light"
                  ? resolvedTheme
                  : readCurrentRootThemeMode()
              const nextMode = resolveEffectiveThemeMode(value)
              runThemeRippleTransition({
                nextMode,
                currentMode,
                origin: event,
                apply: () => setTheme(value),
              })
            }}
            className={cn(
              styles.tileCard,
              "focus-visible:outline-none",
            )}
          >
            {value === "system" ? (
              <ThemePackSwatch swatch={lightSwatch} splitRight={darkSwatch} />
            ) : (
              <ThemePackSwatch swatch={value === "light" ? lightSwatch : darkSwatch} />
            )}
            <span className={styles.modeLabel}>
              <Icon aria-hidden="true" className="size-3.5" />
              <span>{getLabel()}</span>
            </span>
          </button>
        ))}
      </div>
    </FieldSet>
  )
}

const AppearancePaletteSection = memo(function AppearancePaletteSection({
  activePreset,
  activeStyle,
}: {
  activePreset: PersonalPalettePresetId
  activeStyle: PersonalStylePack
}) {
  return (
    <FieldSet className="min-w-0 space-y-2">
      <FieldLegend variant="label" className="mb-2 text-xs font-normal text-muted-foreground">
        {community_settings_appearance_palette_label()}
      </FieldLegend>
      <div
        role="radiogroup"
        aria-label={community_settings_appearance_palette_aria()}
        className={styles.paletteGrid}
      >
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
                flushSync(() => {
                  updatePersonalAppearance({ preset: specimen.id })
                })
                flushSync(() => {
                  syncThemeColorToVisibleBackground()
                })
              }}
              style={orbVars}
              className={cn(
                styles.tileCard,
                styles.paletteCard,
                "focus-visible:outline-none",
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
  )
})

const SETTINGS_ROW_CLASS =
  "flex min-h-12 flex-col items-start gap-2 px-2.5 py-2 @md:flex-row @md:items-center @md:justify-between @md:gap-3 @md:px-4"

const AppearanceSettingsForm = memo(function AppearanceSettingsForm({
  mounted,
  activeStyle,
}: {
  mounted: boolean
  activeStyle: PersonalStylePack
}) {
  const { scaleId, setScaleId, options: textScaleOptions } = useTextScale()
  const activeScaleId: TextScaleId = mounted ? scaleId : "default"
  const storedLocale = useSyncExternalStore(
    subscribeLocalePreference,
    readStoredLocalePreference,
    getServerLocalePreferenceSnapshot,
  )
  const activeLocale: LocalePreference = mounted ? storedLocale : "auto"

  return (
    <Card className="@container gap-0 bg-card/40 py-1.5" data-slot="appearance-settings-group">
      <div className={SETTINGS_ROW_CLASS}>
        <Label id="appearance-text-size-label" className="shrink-0">
          {community_settings_appearance_text_size_label()}
        </Label>
        <Tabs
          value={activeScaleId}
          onValueChange={(nextValue) => setScaleId(nextValue as TextScaleId)}
          className="max-w-full"
        >
          <TabsList
            scrollable
            size="sm"
            aria-labelledby="appearance-text-size-label"
            scrollClassName="max-w-full"
          >
            {textScaleOptions.map((option) => (
              <TabsTrigger key={option.id} value={option.id}>
                {option.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      <div className={SETTINGS_ROW_CLASS}>
        <Label id="appearance-style-label" className="shrink-0">
          {community_settings_appearance_style_label()}
        </Label>
        <Tabs
          value={activeStyle}
          onValueChange={(nextValue) => {
            flushSync(() => {
              updatePersonalAppearance({ stylePack: nextValue as PersonalStylePack })
            })
            flushSync(() => {
              syncThemeColorToVisibleBackground()
            })
          }}
          className="max-w-full"
        >
          <TabsList
            scrollable
            size="sm"
            aria-labelledby="appearance-style-label"
            scrollClassName="max-w-full"
          >
            {STYLE_OPTIONS.map((option) => (
              <TabsTrigger
                key={option.id}
                value={option.id}
                data-testid={tid.appearanceStyleOption(option.id)}
              >
                {option.getLabel()}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
      </div>

      <div className={SETTINGS_ROW_CLASS}>
        <Label id="appearance-language-label" className="shrink-0">
          {community_settings_appearance_language_label()}
        </Label>
        <Select
          value={activeLocale}
          onValueChange={(nextValue) => {
            if (!nextValue || nextValue === activeLocale) return
            applyLocalePreference(nextValue)
          }}
        >
          <SelectTrigger
            size="sm"
            aria-labelledby="appearance-language-label"
            data-testid={tid.appearanceLanguageSelect}
            className="min-w-36 max-w-full text-xs"
          >
            <SelectValue>{getLocaleOptionLabel(activeLocale)}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false} className="min-w-36">
            {LOCALE_OPTIONS.map((option) => (
              <SelectItem key={option} value={option}>
                {getLocaleOptionLabel(option)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </Card>
  )
})

export function AppearanceSettings() {
  const personal = usePersonalAppearance()
  const mounted = useHydratedClient()
  const activeStyle = mounted ? personal.stylePack : "technostalgia"
  const activePreset = mounted ? personal.preset : "cobalt"

  return (
    <div className="flex flex-col gap-5">
      {/* 1. Theme — isolated from TabsIndicator so mode switches skip sync layout reads */}
      <AppearanceThemeModeSection
        mounted={mounted}
        activePreset={activePreset}
        activeStyle={activeStyle}
      />

      {/* 2. Palette — 6 dual-orb OKLCH cards */}
      <AppearancePaletteSection
        activePreset={activePreset}
        activeStyle={activeStyle}
      />

      {/* 3. Settings Form — grouped Technostalgia panel without internal hairlines */}
      <AppearanceSettingsForm
        mounted={mounted}
        activeStyle={activeStyle}
      />
    </div>
  )
}
