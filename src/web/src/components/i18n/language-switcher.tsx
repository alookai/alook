"use client"

import {
  community_settings_appearance_language_label,
} from "#paraglide/messages/community_settings_appearance_language_label"
import {
  community_settings_language_auto_secondary,
} from "#paraglide/messages/community_settings_language_auto_secondary"
import {
  community_settings_language_display_label,
} from "#paraglide/messages/community_settings_language_display_label"
import {
  community_settings_language_name_en,
} from "#paraglide/messages/community_settings_language_name_en"
import {
  community_settings_language_name_ja,
} from "#paraglide/messages/community_settings_language_name_ja"
import {
  community_settings_language_name_ko,
} from "#paraglide/messages/community_settings_language_name_ko"
import {
  community_settings_language_name_zh_cn,
} from "#paraglide/messages/community_settings_language_name_zh_cn"
import {
  community_settings_language_name_zh_tw,
} from "#paraglide/messages/community_settings_language_name_zh_tw"
import { tools_common_auto } from "#paraglide/messages/tools_common_auto"
import { getLocale } from "#paraglide/runtime"
import { Check, ChevronDown, Languages } from "lucide-react"
import {
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type KeyboardEvent,
  type ReactNode,
} from "react"
import { Button } from "@/components/ui/button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useHoverCapable } from "@/hooks/use-hover-capable"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import {
  ACTIVE_LOCALES,
  LOCALE_ENDONYMS,
  applyLocalePreference,
  isSupportedLocale,
  readStoredLocalePreference,
  subscribeLocalePreference,
  type LocalePreference,
} from "@/lib/i18n/locale"
import { cn } from "@/lib/utils"

const LOCALE_OPTIONS: readonly LocalePreference[] = ["auto", ...ACTIVE_LOCALES]

const LOCALE_SECONDARY_LABELS: Readonly<Record<LocalePreference, () => string>> = {
  auto: community_settings_language_auto_secondary,
  en: community_settings_language_name_en,
  "zh-CN": community_settings_language_name_zh_cn,
  "zh-TW": community_settings_language_name_zh_tw,
  ja: community_settings_language_name_ja,
  ko: community_settings_language_name_ko,
}

const getServerSnapshot = (): LocalePreference => "auto"

function getLocalePrimaryLabel(preference: LocalePreference): string {
  return preference === "auto" ? tools_common_auto() : LOCALE_ENDONYMS[preference]
}

function getLocaleSecondaryLabel(
  preference: LocalePreference,
  displayLocale: string,
): string | null {
  if (preference !== "auto" && preference === displayLocale) return null
  const localized = LOCALE_SECONDARY_LABELS[preference]()
  return localized === getLocalePrimaryLabel(preference) ? null : localized
}

function resolveCurrentEndonym(
  preference: LocalePreference,
  displayLocale: string,
): string {
  if (preference !== "auto") return LOCALE_ENDONYMS[preference]
  return isSupportedLocale(displayLocale)
    ? LOCALE_ENDONYMS[displayLocale]
    : LOCALE_ENDONYMS.en
}

function useStoredLocalePreference(): LocalePreference {
  const mounted = useHydratedClient()
  const stored = useSyncExternalStore(
    subscribeLocalePreference,
    readStoredLocalePreference,
    getServerSnapshot,
  )
  return mounted ? stored : "auto"
}

function LanguageOptionList({
  surface,
  activeLocale,
  displayLocale,
  onSelect,
}: {
  surface: string
  activeLocale: LocalePreference
  displayLocale: string
  onSelect: () => void
}) {
  const handleSelect = (option: LocalePreference) => {
    onSelect()
    if (option === activeLocale) return
    applyLocalePreference(option, { surface })
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0
    if (step === 0 && event.key !== "Home" && event.key !== "End") return
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'),
    )
    if (items.length === 0) return
    const current = items.findIndex((item) => item === document.activeElement)
    const next = event.key === "Home"
      ? 0
      : event.key === "End"
        ? items.length - 1
        : (current + step + items.length) % items.length
    event.preventDefault()
    items[next]?.focus()
  }

  return (
    <div
      role="radiogroup"
      aria-label={community_settings_language_display_label()}
      data-slot="language-option-list"
      onKeyDown={handleKeyDown}
      className="flex flex-col gap-0.5"
    >
      {LOCALE_OPTIONS.map((option) => {
        const selected = option === activeLocale
        const primaryLabel = getLocalePrimaryLabel(option)
        const secondaryLabel = getLocaleSecondaryLabel(option, displayLocale)
        return (
          <button
            key={option}
            type="button"
            role="radio"
            aria-checked={selected}
            data-slot="language-option"
            data-locale-option={option}
            data-selected={selected ? "true" : undefined}
            onClick={() => handleSelect(option)}
            className={cn(
              "flex min-h-11 w-full cursor-pointer items-center justify-between gap-3",
              "rounded-xl px-3 py-2 text-left transition-colors duration-150",
              "motion-reduce:transition-none focus-visible:outline-none",
              "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
              "sm:min-h-10",
              option === "auto" && "mb-1.5",
              selected
                ? "bg-accent text-foreground"
                : [
                  "bg-transparent text-foreground active:bg-foreground/10",
                  "[@media(hover:hover)_and_(pointer:fine)]:hover:bg-foreground/6",
                ],
            )}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-sm font-medium leading-snug text-foreground">
                {primaryLabel}
              </span>
              {secondaryLabel ? (
                <span className="truncate text-xs leading-snug text-muted-foreground">
                  {secondaryLabel}
                </span>
              ) : null}
            </span>
            {selected ? (
              <Check aria-hidden="true" className="size-4 shrink-0 text-primary" />
            ) : null}
          </button>
        )
      })}
    </div>
  )
}

function LanguageSwitcherPopover({
  surface,
  triggerSize,
  triggerClassName,
  triggerChildren,
  triggerTestId,
  showTooltip,
  disabled = false,
}: {
  surface: string
  triggerSize: ComponentProps<typeof Button>["size"]
  triggerClassName?: string
  triggerChildren: ReactNode
  triggerTestId?: string
  showTooltip: boolean
  disabled?: boolean
}) {
  const hoverCapable = useHoverCapable()
  const activeLocale = useStoredLocalePreference()
  const displayLocale = getLocale()
  const [open, setOpen] = useState(false)
  const [tooltipOpen, setTooltipOpen] = useState(false)
  const label = community_settings_appearance_language_label()

  const handleOpenChange = (nextOpen: boolean) => {
    if (nextOpen) setTooltipOpen(false)
    setOpen(nextOpen)
  }

  const triggerButton = (
    <Button
      type="button"
      variant="ghost"
      size={triggerSize}
      disabled={disabled}
      aria-label={label}
      data-alook-language-trigger=""
      data-testid={triggerTestId}
      className={triggerClassName}
    />
  )

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      {showTooltip && hoverCapable ? (
        <Tooltip
          open={!open && tooltipOpen}
          onOpenChange={(next) => setTooltipOpen(!open && next)}
        >
          <PopoverTrigger render={<TooltipTrigger render={triggerButton} />}>
            {triggerChildren}
          </PopoverTrigger>
          <TooltipContent>{label}</TooltipContent>
        </Tooltip>
      ) : (
        <PopoverTrigger render={triggerButton}>
          {triggerChildren}
        </PopoverTrigger>
      )}
      <PopoverContent
        side="bottom"
        align="end"
        sideOffset={8}
        collisionPadding={16}
        data-alook-language-popover=""
        className={cn(
          "w-[min(15.5rem,248px,calc(var(--app-safe-width,100vw)-2rem))]",
          "rounded-2xl border border-border bg-popover p-1.5",
          "text-popover-foreground shadow-lg",
        )}
      >
        <LanguageOptionList
          surface={surface}
          activeLocale={activeLocale}
          displayLocale={displayLocale}
          onSelect={() => handleOpenChange(false)}
        />
      </PopoverContent>
    </Popover>
  )
}

export function LanguageSwitcherButton({
  surface = "user_settings_header",
  className,
  disabled = false,
  triggerTestId,
}: {
  surface?: string
  className?: string
  disabled?: boolean
  triggerTestId?: string
}) {
  const activeLocale = useStoredLocalePreference()
  const currentEndonym = resolveCurrentEndonym(activeLocale, getLocale())

  return (
    <LanguageSwitcherPopover
      surface={surface}
      triggerSize="sm"
      showTooltip={false}
      disabled={disabled}
      triggerTestId={triggerTestId}
      triggerClassName={cn(
        "h-11 max-w-42 gap-1.5 rounded-lg px-2.5 text-sm font-medium",
        "text-muted-foreground hover:text-foreground",
        "aria-expanded:bg-accent aria-expanded:text-foreground",
        "sm:h-8 sm:text-xs",
        className,
      )}
      triggerChildren={(
        <>
          <Languages aria-hidden="true" className="size-4 shrink-0" />
          <span className="truncate leading-snug">{currentEndonym}</span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 opacity-70 transition-transform duration-150",
              "group-aria-expanded/button:rotate-180 motion-reduce:transition-none",
            )}
          />
        </>
      )}
    />
  )
}

export function LandingLanguageToggle({
  className,
  surface = "landing_nav",
  triggerTestId,
}: {
  className?: string
  surface?: string
  triggerTestId?: string
}) {
  return (
    <LanguageSwitcherPopover
      surface={surface}
      triggerSize="icon"
      showTooltip
      triggerTestId={triggerTestId}
      triggerClassName={cn(
        "transition-opacity aria-expanded:bg-accent aria-expanded:text-foreground",
        className,
      )}
      triggerChildren={<Languages aria-hidden="true" className="size-4" />}
    />
  )
}
