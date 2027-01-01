"use client"

import {
  community_settings_appearance_language_label,
} from "#paraglide/messages/community_settings_appearance_language_label"
import { getLocale } from "#paraglide/runtime"
import { ChevronDown, Languages } from "lucide-react"
import { lazy, Suspense, useRef, useState, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { useHydratedClient } from "@/hooks/use-hydrated-client"
import {
  LOCALE_ENDONYMS,
  isSupportedLocale,
  readStoredLocalePreference,
  subscribeLocalePreference,
  type LocalePreference,
} from "@/lib/i18n/locale"
import { cn } from "@/lib/utils"

const loadLanguageSwitcherMenu = () => import("./language-switcher-menu")
const LazyLanguageSwitcherMenu = lazy(loadLanguageSwitcherMenu)

const getServerSnapshot = (): LocalePreference => "auto"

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

function useLanguageMenuState() {
  const [open, setOpen] = useState(false)
  const [loaded, setLoaded] = useState(false)

  const preload = () => {
    void loadLanguageSwitcherMenu()
  }

  const handleClick = () => {
    setLoaded(true)
    setOpen((current) => !current)
  }

  return { open, loaded, setOpen, preload, handleClick }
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
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const activeLocale = useStoredLocalePreference()
  const displayLocale = getLocale()
  const currentEndonym = resolveCurrentEndonym(activeLocale, displayLocale)
  const label = community_settings_appearance_language_label()
  const { open, loaded, setOpen, preload, handleClick } = useLanguageMenuState()

  return (
    <>
      <Button
        ref={anchorRef}
        type="button"
        variant="ghost"
        size="sm"
        disabled={disabled}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-alook-language-trigger=""
        data-testid={triggerTestId}
        onPointerEnter={preload}
        onFocus={preload}
        onClick={handleClick}
        className={cn(
          "h-11 max-w-44 gap-1.5 rounded-lg px-2.5 text-sm font-medium",
          "text-muted-foreground hover:text-foreground",
          "aria-expanded:bg-accent aria-expanded:text-foreground",
          "sm:h-8 sm:text-xs",
          className,
        )}
      >
        <Languages aria-hidden="true" className="size-4 shrink-0" />
        <span className="truncate leading-snug">{currentEndonym}</span>
        <ChevronDown
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 opacity-70 transition-transform duration-150",
            "motion-reduce:transition-none",
            open && "rotate-180",
          )}
        />
      </Button>
      {loaded ? (
        <Suspense fallback={null}>
          <LazyLanguageSwitcherMenu
            anchor={anchorRef}
            open={open}
            onOpenChange={setOpen}
            surface={surface}
            activeLocale={activeLocale}
            displayLocale={displayLocale}
          />
        </Suspense>
      ) : null}
    </>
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
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const activeLocale = useStoredLocalePreference()
  const displayLocale = getLocale()
  const label = community_settings_appearance_language_label()
  const { open, loaded, setOpen, preload, handleClick } = useLanguageMenuState()

  return (
    <>
      <IconButton
        ref={anchorRef}
        type="button"
        variant="ghost"
        size="icon"
        tooltip={open ? null : label}
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-alook-language-trigger=""
        data-testid={triggerTestId}
        onPointerEnter={preload}
        onFocus={preload}
        onClick={handleClick}
        className={cn(
          "transition-opacity aria-expanded:bg-accent aria-expanded:text-foreground",
          className,
        )}
      >
        <Languages aria-hidden="true" className="size-4" />
      </IconButton>
      {loaded ? (
        <Suspense fallback={null}>
          <LazyLanguageSwitcherMenu
            anchor={anchorRef}
            open={open}
            onOpenChange={setOpen}
            surface={surface}
            activeLocale={activeLocale}
            displayLocale={displayLocale}
          />
        </Suspense>
      ) : null}
    </>
  )
}
