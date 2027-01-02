"use client"

import {
  community_settings_language_auto_secondary,
} from "#paraglide/messages/community_settings_language_auto_secondary"
import {
  community_settings_language_display_label,
} from "#paraglide/messages/community_settings_language_display_label"
import { community_settings_language_name_en } from "#paraglide/messages/community_settings_language_name_en"
import { community_settings_language_name_ja } from "#paraglide/messages/community_settings_language_name_ja"
import { community_settings_language_name_ko } from "#paraglide/messages/community_settings_language_name_ko"
import { community_settings_language_name_zh_cn } from "#paraglide/messages/community_settings_language_name_zh_cn"
import { community_settings_language_name_zh_tw } from "#paraglide/messages/community_settings_language_name_zh_tw"
import { tools_common_auto } from "#paraglide/messages/tools_common_auto"
import { Check } from "lucide-react"
import { useRef, type KeyboardEvent, type RefObject } from "react"
import { Popover, PopoverContent } from "@/components/ui/popover"
import { resolveEventTargetElement, useOutsideDismiss } from "@/hooks/use-outside-dismiss"
import {
  ACTIVE_LOCALES,
  BASE_LOCALE,
  LOCALE_ENDONYMS,
  applyLocalePreference,
  resolveLocaleFromLanguages,
  type LocalePreference,
} from "@/lib/i18n/locale"
import {
  isLocalizedWave1Path,
  localizePublicPath,
  stripLocalePrefix,
} from "@/lib/i18n/public-routes"
import { cn } from "@/lib/utils"

export type LanguageSwitcherMode = "preference" | "public-route"

export interface LanguageSwitcherMenuProps {
  anchor: RefObject<HTMLButtonElement | null>
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: LanguageSwitcherMode
  surface: string
  activeLocale: LocalePreference
  storedLocale: LocalePreference
  displayLocale: string
}

const LOCALE_OPTIONS: readonly LocalePreference[] = ["auto", ...ACTIVE_LOCALES]

const LOCALE_SECONDARY_LABELS: Readonly<Record<LocalePreference, () => string>> = {
  auto: community_settings_language_auto_secondary,
  en: community_settings_language_name_en,
  "zh-CN": community_settings_language_name_zh_cn,
  "zh-TW": community_settings_language_name_zh_tw,
  ja: community_settings_language_name_ja,
  ko: community_settings_language_name_ko,
}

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

export default function LanguageSwitcherMenu({
  anchor,
  open,
  onOpenChange,
  mode,
  surface,
  activeLocale,
  storedLocale,
  displayLocale,
}: LanguageSwitcherMenuProps) {
  const popupRef = useRef<HTMLDivElement | null>(null)
  useOutsideDismiss(
    open,
    () => onOpenChange(false),
    (target) => {
      const element = resolveEventTargetElement(target)
      if (!element) return true
      return Boolean(popupRef.current?.contains(element) || anchor.current?.contains(element))
    },
  )

  const handleSelect = (option: LocalePreference) => {
    onOpenChange(false)
    if (mode === "public-route" && typeof window !== "undefined") {
      const { pathname, search, hash } = window.location
      const stripped = stripLocalePrefix(pathname)
      if (isLocalizedWave1Path(stripped.basePath)) {
        const targetLocale = option === "auto"
          ? (resolveLocaleFromLanguages(navigator.languages) ?? BASE_LOCALE)
          : option
        const targetPath = localizePublicPath(stripped.basePath, targetLocale)
        const currentPath = localizePublicPath(stripped.basePath, stripped.locale)
        if (option !== "auto" && targetPath === currentPath && storedLocale === option) return
        applyLocalePreference(option, { surface, reload: false })
        if (targetPath !== currentPath) {
          // eslint-disable-next-line @next/next/no-location-assign-relative-destination -- Cross-locale navigation requires a full document load so <html lang> and the sync locale dictionary load before hydration.
          window.location.assign(`${targetPath}${search}${hash}`)
        }
        return
      }
      if (option === activeLocale) return
      applyLocalePreference(option, { surface, reload: false })
      return
    }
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
        : current === -1
          ? (step > 0 ? 0 : items.length - 1)
          : (current + step + items.length) % items.length
    event.preventDefault()
    items[next]?.focus()
  }

  const handlePopoverOpenChange = (
    nextOpen: boolean,
    details?: { reason?: string; event?: Event },
  ) => {
    if (!nextOpen && details?.reason === "outside-press") {
      const target = resolveEventTargetElement(details.event?.target ?? null)
      if (target && anchor.current?.contains(target)) return
    }
    onOpenChange(nextOpen)
  }

  return (
    <Popover dismissOutside={false} open={open} onOpenChange={handlePopoverOpenChange}>
      <PopoverContent
        ref={popupRef}
        anchor={anchor}
        side="bottom"
        align="end"
        sideOffset={8}
        collisionPadding={16}
        initialFocus={() =>
          popupRef.current?.querySelector<HTMLButtonElement>(
            '[role="radio"][aria-checked="true"]',
          ) ?? true}
        finalFocus={(closeType) =>
          (closeType === "keyboard" ? anchor.current : false)}
        onKeyDown={handleKeyDown}
        data-alook-language-popover=""
        className="w-60 rounded-2xl border border-border bg-popover p-1.5 text-popover-foreground shadow-lg"
      >
        <div
          role="radiogroup"
          aria-label={community_settings_language_display_label()}
          data-slot="language-option-list"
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
                tabIndex={selected ? 0 : -1}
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
                    : "bg-transparent text-foreground hover:bg-accent/50 active:bg-muted",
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
      </PopoverContent>
    </Popover>
  )
}
