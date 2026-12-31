"use client"

import {
  useCallback,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react"
import { community_settings_server_theme_active_note } from "#paraglide/messages/community_settings_server_theme_active_note"
import { community_settings_server_theme_custom_desc_suffix } from "#paraglide/messages/community_settings_server_theme_custom_desc_suffix"
import { community_settings_server_theme_dark_opted_in_desc } from "#paraglide/messages/community_settings_server_theme_dark_opted_in_desc"
import { community_settings_server_theme_dark_opted_out_desc } from "#paraglide/messages/community_settings_server_theme_dark_opted_out_desc"
import { community_settings_server_theme_default } from "#paraglide/messages/community_settings_server_theme_default"
import { community_settings_server_theme_default_note } from "#paraglide/messages/community_settings_server_theme_default_note"
import { community_settings_server_theme_group_label } from "#paraglide/messages/community_settings_server_theme_group_label"
import { community_settings_server_theme_hidden_note } from "#paraglide/messages/community_settings_server_theme_hidden_note"
import { community_settings_server_theme_partner } from "#paraglide/messages/community_settings_server_theme_partner"
import { community_settings_server_theme_preview_design } from "#paraglide/messages/community_settings_server_theme_preview_design"
import { community_settings_server_theme_preview_general } from "#paraglide/messages/community_settings_server_theme_preview_general"
import { community_settings_server_theme_preview_join } from "#paraglide/messages/community_settings_server_theme_preview_join"
import { community_settings_server_theme_preview_live } from "#paraglide/messages/community_settings_server_theme_preview_live"
import { community_settings_server_theme_preview_releases } from "#paraglide/messages/community_settings_server_theme_preview_releases"
import { community_settings_server_theme_seasonal } from "#paraglide/messages/community_settings_server_theme_seasonal"
import { community_settings_server_theme_show_custom } from "#paraglide/messages/community_settings_server_theme_show_custom"
import { community_settings_server_theme_split_preview_aria } from "#paraglide/messages/community_settings_server_theme_split_preview_aria"
import { community_settings_server_theme_use_full_dark } from "#paraglide/messages/community_settings_server_theme_use_full_dark"
import { community_settings_server_theme_use_prefix } from "#paraglide/messages/community_settings_server_theme_use_prefix"
import { community_settings_theme_mode_dark } from "#paraglide/messages/community_settings_theme_mode_dark"
import { community_settings_theme_mode_light } from "#paraglide/messages/community_settings_theme_mode_light"
import { tools_mcp_server_trigger } from "#paraglide/messages/tools_mcp_server_trigger"
import {
  canListPartnerThemePackInCatalog,
} from "@alook/shared/partner-theme-pack"
import { parseServerThemeConfig } from "@alook/shared/server-theme"
import { Check, ChevronDown, ChevronLeft, ChevronRight, Eye } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { SURFACE_TONAL_CLASS } from "@/components/ui/surface"
import { getThemeScopeDomProps } from "@/lib/theme/pack-contract"
import {
  getDynamicPartnerThemePack,
  listDynamicPartnerThemePacks,
} from "@/lib/theme/pack-registry-runtime"
import {
  buildDynamicPartnerSwatch,
  usePartnerThemeCatalog,
} from "@/lib/theme/partner-theme-catalog"
import {
  DEFAULT_THEME_PACK_ID,
  THEME_PACKS,
  getThemePack,
  isThemePackId,
  packSupportsMode,
  type ThemePackDefinition,
  type ThemePackSwatchSpec,
} from "@/lib/theme/registry"
import {
  createThemeScope,
  resolveServerThemePackSlug,
  setServerThemeModeOverride,
  setServerThemeOptOut,
  useHydratedThemeScope,
  useServerThemeModeOverride,
  useServerThemeOptOut,
  useShellThemeScope,
} from "@/lib/theme/theme-scope"
import { useThemePackLoadVersion } from "@/hooks/use-theme-pack-assets"
import { tid } from "@/lib/community/testids"
import { preloadThemePack } from "@/lib/theme/theme-styles"
import { cn } from "@/lib/utils"
import appearanceStyles from "./appearance-settings.module.css"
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

function SplitPreviewPaneContent({
  serverName,
  isBuiltinPack,
}: {
  serverName: string
  isBuiltinPack: boolean
}) {
  return (
    <>
      <div className={styles.previewRail} aria-hidden="true">
        <span className="size-2.5 rounded bg-primary" />
        <span className="size-2.5 rounded-full bg-muted" />
        <span className="size-2.5 rounded-full bg-muted" />
      </div>
      <div className={styles.previewSidebar} aria-hidden="true">
        <span
          data-channel-tree-row={isBuiltinPack ? "" : undefined}
          data-active="true"
          className={styles.previewChannelActive}
        >
          <span className={styles.previewChannelLabel}>
            {community_settings_server_theme_preview_general()}
          </span>
        </span>
        <span className={styles.previewChannelMuted}>
          <span className={styles.previewChannelLabel}>
            {community_settings_server_theme_preview_design()}
          </span>
        </span>
        <span className={styles.previewChannelMuted}>
          <span className={styles.previewChannelLabel}>
            {community_settings_server_theme_preview_releases()}
          </span>
        </span>
      </div>
      <div className={styles.previewMain} aria-hidden="true">
        <div className={styles.previewMsg}>
          <span className="truncate text-xs font-semibold leading-snug text-foreground">
            {serverName || tools_mcp_server_trigger()}
          </span>
          <span className="text-xs leading-tight text-muted-foreground">
            {community_settings_server_theme_preview_live()}
          </span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className={styles.previewLink}>#general</span>
          <span className={styles.previewCta}>
            {community_settings_server_theme_preview_join()}
          </span>
        </div>
      </div>
    </>
  )
}

function ServerThemeSplitPreview({
  packId,
  serverName,
}: {
  packId: string
  serverName: string
}) {
  const [split, setSplit] = useState(50)
  const frameRef = useRef<HTMLDivElement>(null)
  const dragRectRef = useRef<{ left: number; width: number } | null>(null)
  const packLoadVersion = useThemePackLoadVersion()

  const rawLightScope = useMemo(() => {
    void packLoadVersion
    return createThemeScope({ scopeId: `preview-light:${packId}`, packId, mode: "light" })
  }, [packId, packLoadVersion])
  const rawDarkScope = useMemo(() => {
    void packLoadVersion
    return createThemeScope({ scopeId: `preview-dark:${packId}`, packId, mode: "dark" })
  }, [packId, packLoadVersion])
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
        <SplitPreviewPaneContent serverName={serverName} isBuiltinPack={isThemePackId(packId)} />
      </div>
      <div
        {...lightDomProps}
        data-slot="server-theme-preview-pane"
        data-preview-pane="light"
        className={cn(lightDomProps.className, styles.previewPane, styles.previewLightPane)}
      >
        <SplitPreviewPaneContent serverName={serverName} isBuiltinPack={isThemePackId(packId)} />
      </div>

      <span className={cn(styles.previewCornerTag, "left-2")}>
        {community_settings_theme_mode_light()}
      </span>
      <span className={cn(styles.previewCornerTag, "right-2")}>
        {community_settings_theme_mode_dark()}
      </span>

      <button
        type="button"
        role="slider"
        aria-label={community_settings_server_theme_split_preview_aria()}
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

interface PartnerThemePickerOption {
  readonly id: string
  readonly label: string
  readonly swatch: ThemePackSwatchSpec
  readonly darkSwatch: ThemePackSwatchSpec
}

const DEFAULT_CATEGORY_PACKS = THEME_PACKS.filter((pack) => pack.category === "default")
const SEASONAL_CATEGORY_PACKS: readonly PartnerThemePickerOption[] = THEME_PACKS
  .filter((pack) => pack.category === "seasonal")
  .map((pack) => ({
    id: pack.id,
    label: pack.label,
    swatch: pack.swatch,
    darkSwatch: pack.darkSwatch,
  }))
const BUILTIN_PACK_ID_SET: ReadonlySet<string> = new Set(THEME_PACKS.map((pack) => pack.id))

function CollapsibleThemePackSection({
  label,
  testId,
  options,
  activePackId,
  isSectionActive,
  disabled,
  onSelect,
}: {
  label: string
  testId: string
  options: readonly PartnerThemePickerOption[]
  activePackId: string
  isSectionActive: boolean
  disabled: boolean
  onSelect: (packId: string) => void
}) {
  const [openOverride, setOpenOverride] = useState<boolean | null>(null)
  const [prevActive, setPrevActive] = useState(isSectionActive)
  if (isSectionActive !== prevActive) {
    setPrevActive(isSectionActive)
    if (isSectionActive) setOpenOverride(true)
  }
  const expanded = openOverride ?? isSectionActive
  const panelId = useId()

  if (options.length === 0) return null

  return (
    <div className="space-y-3 pt-2">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid={testId}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setOpenOverride(!expanded)}
        className="gap-1.5 text-xs font-medium text-muted-foreground hover:text-foreground"
      >
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
            expanded ? "rotate-0" : "-rotate-90",
          )}
        />
        <span>{label}</span>
      </Button>
      {expanded && (
        <div
          id={panelId}
          className="grid grid-cols-1 gap-3 sm:grid-cols-2"
        >
          {options.map((pack) => (
            <ThemePackOptionCard
              key={pack.id}
              pack={pack}
              selected={pack.id === activePackId}
              disabled={disabled}
              onSelect={() => onSelect(pack.id)}
            />
          ))}
        </div>
      )}
    </div>
  )
}

function GeneralThemePaletteCard({
  pack,
  selected,
  disabled,
  onSelect,
}: {
  pack: ThemePackDefinition
  selected: boolean
  disabled: boolean
  onSelect: () => void
}) {
  const orbVars = {
    "--orb-light": pack.swatch.cta,
    "--orb-dark": pack.darkSwatch.cta,
  } as CSSProperties
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      data-theme-pack-option={pack.id}
      onPointerEnter={() => preloadThemePack(pack.id)}
      onFocus={() => preloadThemePack(pack.id)}
      onClick={onSelect}
      style={orbVars}
      className={cn(
        appearanceStyles.tileCard,
        appearanceStyles.paletteCard,
        "stagger-fade focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60",
      )}
    >
      <span aria-hidden="true" className={appearanceStyles.orbPair}>
        <span className={cn(appearanceStyles.orb, appearanceStyles.orbLight)} />
        <span className={cn(appearanceStyles.orb, appearanceStyles.orbDark)} />
      </span>
      <span className={appearanceStyles.paletteName}>
        {pack.id === DEFAULT_THEME_PACK_ID
          ? community_settings_server_theme_default()
          : pack.label}
      </span>
    </button>
  )
}

function ThemePackOptionCard({
  pack,
  selected,
  disabled,
  onSelect,
}: {
  pack: PartnerThemePickerOption
  selected: boolean
  disabled: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      disabled={disabled}
      data-theme-pack-option={pack.id}
      onPointerEnter={() => preloadThemePack(pack.id)}
      onFocus={() => preloadThemePack(pack.id)}
      onClick={onSelect}
      className={cn(
        "stagger-fade flex flex-col gap-2.5 rounded-xl border p-2.5 text-left transition-colors",
        "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring focus-visible:outline-none",
        "disabled:pointer-events-none disabled:opacity-60",
        selected
          ? "border-primary bg-accent/55"
          : "border-border bg-card hover:bg-accent/35",
      )}
    >
      <ThemePackSwatch swatch={pack.swatch} splitRight={pack.darkSwatch} />
      <div className="flex items-center justify-between gap-2 px-0.5">
        <span className="truncate text-sm font-medium text-foreground">
          {pack.label}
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
  usePartnerThemeCatalog({ enabled: true })
  const packLoadVersion = useThemePackLoadVersion()
  const activePackId = resolveServerThemePackSlug(serverTheme)
  const partnerOptions = useMemo<readonly PartnerThemePickerOption[]>(() => {
    void packLoadVersion
    const dynamicOptions: PartnerThemePickerOption[] = []
    for (const entry of listDynamicPartnerThemePacks()) {
      if (BUILTIN_PACK_ID_SET.has(entry.id)) continue
      if (
        !canListPartnerThemePackInCatalog(
          { id: entry.id, status: entry.status, eligibleServerIds: null },
          { serverId: "picker", activePackId },
        )
      ) {
        continue
      }
      dynamicOptions.push({
        id: entry.id,
        label: entry.label,
        swatch: buildDynamicPartnerSwatch(entry.config.swatch.light, false),
        darkSwatch: buildDynamicPartnerSwatch(entry.config.swatch.dark, true),
      })
    }
    return dynamicOptions
  }, [activePackId, packLoadVersion])

  const isSeasonalActive =
    isThemePackId(activePackId) && getThemePack(activePackId).category === "seasonal"
  const isPartnerActive = !isThemePackId(activePackId) && activePackId !== DEFAULT_THEME_PACK_ID
  const disabled = saving || !onUpdateTheme

  const handleSelectPack = (packId: string) => {
    if (packId === activePackId || saving) return
    onUpdateTheme?.(packId === DEFAULT_THEME_PACK_ID ? null : packId)
  }

  return (
    <div className="space-y-4">
      <ServerThemeSplitPreview packId={activePackId} serverName={serverName} />

      <div
        role="radiogroup"
        aria-label={community_settings_server_theme_group_label()}
        className="space-y-4"
      >
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          {DEFAULT_CATEGORY_PACKS.map((pack) => (
            <GeneralThemePaletteCard
              key={pack.id}
              pack={pack}
              selected={pack.id === activePackId}
              disabled={disabled}
              onSelect={() => handleSelectPack(pack.id)}
            />
          ))}
        </div>

        <CollapsibleThemePackSection
          label={community_settings_server_theme_seasonal()}
          testId={tid.serverThemeSeasonalToggle}
          options={SEASONAL_CATEGORY_PACKS}
          activePackId={activePackId}
          isSectionActive={isSeasonalActive}
          disabled={disabled}
          onSelect={handleSelectPack}
        />

        <CollapsibleThemePackSection
          label={community_settings_server_theme_partner()}
          testId={tid.serverThemePartnerToggle}
          options={partnerOptions}
          activePackId={activePackId}
          isSectionActive={isPartnerActive}
          disabled={disabled}
          onSelect={handleSelectPack}
        />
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
  useThemePackLoadVersion()
  const shellScope = useShellThemeScope()
  const optedOut = useServerThemeOptOut(serverId)
  const modeOverride = useServerThemeModeOverride(serverId)
  const parsedServerTheme = parseServerThemeConfig(serverTheme)
  const serverPackId = resolveServerThemePackSlug(serverTheme)
  const isBuiltinServerPack = isThemePackId(serverPackId)
  const serverPack = getThemePack(serverPackId)
  const dynamicServerPack = isBuiltinServerPack ? null : getDynamicPartnerThemePack(serverPackId)
  const serverPackLabel = isBuiltinServerPack
    ? serverPack.label
    : (dynamicServerPack?.label ?? serverPackId)
  const hasCustomServerTheme = serverPackId !== DEFAULT_THEME_PACK_ID
  const isDarkOnlyServerPack =
    hasCustomServerTheme
    && ((isBuiltinServerPack && !packSupportsMode(serverPack, "light"))
      || parsedServerTheme?.mode === "dark")
  const showDarkOptIn =
    isDarkOnlyServerPack
    && shellScope.mode === "light"
    && !optedOut
  const darkOptedIn = modeOverride === "dark"

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div className="text-sm font-medium text-foreground">
            {community_settings_server_theme_show_custom()}
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            <span>{community_settings_server_theme_use_prefix()}</span>
            <span className="font-medium text-foreground">{serverName}</span>
            <span>{community_settings_server_theme_custom_desc_suffix()}</span>
          </p>
        </div>
        <Switch
          aria-label={community_settings_server_theme_show_custom()}
          checked={!optedOut}
          onCheckedChange={(checked) => setServerThemeOptOut(serverId, !checked)}
          className="mt-0.5 shrink-0"
        />
      </div>

      {showDarkOptIn && (
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-medium text-foreground">
              {community_settings_server_theme_use_full_dark({ themeName: serverPackLabel })}
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {darkOptedIn
                ? community_settings_server_theme_dark_opted_in_desc({
                    serverName,
                    themeName: serverPackLabel,
                  })
                : community_settings_server_theme_dark_opted_out_desc({
                    themeName: serverPackLabel,
                  })}
            </p>
          </div>
          <Switch
            data-testid={tid.serverThemeDarkOptIn}
            aria-label={community_settings_server_theme_use_full_dark({ themeName: serverPackLabel })}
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
          {hasCustomServerTheme
            ? optedOut
              ? community_settings_server_theme_hidden_note({ serverName })
              : community_settings_server_theme_active_note({
                  serverName: "\0S\0",
                  themeName: "\0T\0",
                })
                  .split(/(\0[ST]\0)/)
                  .map((part, idx) =>
                    part === "\0S\0" ? (
                      <span key={idx} className="font-medium text-foreground">
                        {serverName}
                      </span>
                    ) : part === "\0T\0" ? (
                      <span key={idx} className="font-medium text-foreground">
                        {serverPackLabel}
                      </span>
                    ) : (
                      part
                    ),
                  )
            : community_settings_server_theme_default_note({ serverName })}
        </span>
      </div>
    </div>
  )
}
