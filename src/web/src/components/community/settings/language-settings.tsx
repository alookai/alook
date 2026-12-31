"use client"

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
import { useSyncExternalStore } from "react"
import { Card } from "@/components/ui/card"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import { tid } from "@/lib/community/testids"
import {
  ACTIVE_LOCALES,
  LOCALE_ENDONYMS,
  applyLocalePreference,
  readStoredLocalePreference,
  subscribeLocalePreference,
  type LocalePreference,
} from "@/lib/i18n/locale"

const LOCALE_OPTIONS: readonly LocalePreference[] = ["auto", ...ACTIVE_LOCALES]

const LOCALE_SECONDARY_LABELS: Readonly<Record<LocalePreference, () => string>> = {
  auto: community_settings_language_auto_secondary,
  en: community_settings_language_name_en,
  "zh-CN": community_settings_language_name_zh_cn,
  "zh-TW": community_settings_language_name_zh_tw,
  ja: community_settings_language_name_ja,
  ko: community_settings_language_name_ko,
}

const SETTINGS_ROW_CLASS =
  "flex min-h-12 flex-col items-start gap-2 px-2.5 py-2 "
  + "@md:flex-row @md:items-center @md:justify-between @md:gap-3 @md:px-4"

function getServerLocalePreferenceSnapshot(): LocalePreference {
  return "auto"
}

function getLocalePrimaryLabel(preference: LocalePreference): string {
  return preference === "auto" ? tools_common_auto() : LOCALE_ENDONYMS[preference]
}

function getLocaleSecondaryLabel(
  preference: LocalePreference,
  activeDisplayLocale: string,
): string | null {
  if (preference !== "auto" && preference === activeDisplayLocale) return null
  const localized = LOCALE_SECONDARY_LABELS[preference]()
  return localized === getLocalePrimaryLabel(preference) ? null : localized
}

export function LanguageSettings() {
  const mounted = useHydratedClient()
  const storedLocale = useSyncExternalStore(
    subscribeLocalePreference,
    readStoredLocalePreference,
    getServerLocalePreferenceSnapshot,
  )
  const activeLocale: LocalePreference = mounted ? storedLocale : "auto"
  const activeDisplayLocale = getLocale()

  return (
    <Card className="@container gap-0 bg-card/40 py-1.5" data-language-settings-group="">
      <div className={SETTINGS_ROW_CLASS}>
        <Label id="settings-language-label" className="shrink-0">
          {community_settings_language_display_label()}
        </Label>
        <Select
          value={activeLocale}
          onValueChange={(nextValue) => {
            if (!nextValue || nextValue === activeLocale) return
            applyLocalePreference(nextValue, { surface: "language_settings" })
          }}
        >
          <SelectTrigger
            size="sm"
            aria-labelledby="settings-language-label"
            data-testid={tid.settingsLanguageSelect}
            className="w-full text-xs @md:w-auto @md:min-w-44"
          >
            <SelectValue>{getLocalePrimaryLabel(activeLocale)}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end" alignItemWithTrigger={false} className="min-w-60">
            {LOCALE_OPTIONS.map((option) => {
              const primaryLabel = getLocalePrimaryLabel(option)
              const secondaryLabel = getLocaleSecondaryLabel(option, activeDisplayLocale)
              return (
                <SelectItem key={option} value={option}>
                  <span className="flex w-full items-center justify-between gap-4">
                    <span>{primaryLabel}</span>
                    {secondaryLabel ? (
                      <span className="text-xs text-muted-foreground">{secondaryLabel}</span>
                    ) : null}
                  </span>
                </SelectItem>
              )
            })}
          </SelectContent>
        </Select>
      </div>
    </Card>
  )
}
