"use client"

import {
  community_settings_appearance_language_label,
} from "#paraglide/messages/community_settings_appearance_language_label"
import { getLocale } from "#paraglide/runtime"
import { ChevronDown, Languages } from "lucide-react"
import { useRef, useState, useSyncExternalStore, type ComponentType } from "react"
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
import {
  isLocalizedWave1Path,
  stripLocalePrefix,
} from "@/lib/i18n/public-routes"
import { cn } from "@/lib/utils"
import type { LanguageSwitcherMenuProps, LanguageSwitcherMode } from "./language-switcher-menu"

type MenuComponent = ComponentType<LanguageSwitcherMenuProps>

let cachedMenu: MenuComponent | null = null
let pendingMenuLoad: Promise<MenuComponent | null> | null = null

function loadLanguageMenu(): Promise<MenuComponent | null> {
  if (cachedMenu) return Promise.resolve(cachedMenu)
  if (!pendingMenuLoad) {
    pendingMenuLoad = import("./language-switcher-menu")
      .then((mod) => {
        cachedMenu = mod.default
        return mod.default
      })
      .catch(() => null)
      .finally(() => {
        pendingMenuLoad = null
      })
  }
  return pendingMenuLoad
}

const getServerSnapshot = (): LocalePreference => "auto"

function resolveCurrentEndonym(preference: LocalePreference, displayLocale: string): string {
  if (preference !== "auto") return LOCALE_ENDONYMS[preference]
  return isSupportedLocale(displayLocale) ? LOCALE_ENDONYMS[displayLocale] : LOCALE_ENDONYMS.en
}

type SharedSwitcherProps = {
  surface?: string
  className?: string
  disabled?: boolean
  hidden?: boolean
  triggerTestId?: string
}

function resolveActiveSwitcherLocale(
  mode: LanguageSwitcherMode,
  mounted: boolean,
  storedLocale: LocalePreference,
  displayLocale: string,
): LocalePreference {
  if (mode === "public-route") {
    const pathname = typeof window !== "undefined" ? window.location.pathname : "/"
    const stripped = stripLocalePrefix(pathname)
    if (isLocalizedWave1Path(stripped.basePath)) {
      return isSupportedLocale(displayLocale) ? displayLocale : stripped.locale
    }
  }
  return mounted ? storedLocale : "auto"
}

function LanguageSwitcherShell({
  variant,
  mode,
  surface,
  className,
  disabled = false,
  hidden = false,
  triggerTestId,
}: SharedSwitcherProps & {
  variant: "compact" | "icon"
  mode: LanguageSwitcherMode
  surface: string
}) {
  const anchorRef = useRef<HTMLButtonElement | null>(null)
  const mounted = useHydratedClient()
  const storedLocale = useSyncExternalStore(
    subscribeLocalePreference,
    readStoredLocalePreference,
    getServerSnapshot,
  )
  const displayLocale = getLocale()
  const activeLocale = resolveActiveSwitcherLocale(mode, mounted, storedLocale, displayLocale)
  const label = community_settings_appearance_language_label()
  const [open, setOpen] = useState(false)
  const [prevHidden, setPrevHidden] = useState(hidden)
  const [MenuComponent, setMenuComponent] = useState<MenuComponent | null>(() => cachedMenu)

  if (hidden !== prevHidden) {
    setPrevHidden(hidden)
    if (hidden) setOpen(false)
  }

  const isOpen = open && !hidden
  const preload = () => {
    void loadLanguageMenu()
  }
  const handleClick = () => {
    if (isOpen || MenuComponent) {
      setOpen(!isOpen)
      return
    }
    setOpen(true)
    void loadLanguageMenu().then((loaded) => {
      if (!anchorRef.current?.isConnected) return
      if (loaded) setMenuComponent(() => loaded)
      else setOpen(false)
    })
  }
  const triggerProps = {
    type: "button" as const,
    variant: "ghost" as const,
    disabled,
    "aria-label": label,
    "aria-haspopup": "dialog" as const,
    "aria-expanded": isOpen,
    "data-alook-language-trigger": "",
    "data-testid": triggerTestId,
    onPointerEnter: preload,
    onFocus: preload,
    onClick: handleClick,
  }

  return (
    <>
      {variant === "compact" ? (
        <Button
          ref={anchorRef}
          {...triggerProps}
          size="sm"
          className={cn(
            "h-8 max-w-44 gap-1.5 rounded-lg px-2.5 text-xs font-medium",
            "text-muted-foreground hover:text-foreground",
            "aria-expanded:bg-accent aria-expanded:text-foreground",
            className,
          )}
        >
          <Languages aria-hidden="true" className="size-4 shrink-0" />
          <span className="truncate leading-snug">
            {resolveCurrentEndonym(activeLocale, displayLocale)}
          </span>
          <ChevronDown
            aria-hidden="true"
            className={cn(
              "size-3.5 shrink-0 opacity-70 transition-transform duration-150",
              "motion-reduce:transition-none",
              isOpen && "rotate-180",
            )}
          />
        </Button>
      ) : (
        <IconButton
          ref={anchorRef}
          {...triggerProps}
          size="icon"
          tooltip={isOpen ? null : label}
          className={cn(
            "transition-opacity aria-expanded:bg-accent aria-expanded:text-foreground",
            className,
          )}
        >
          <Languages aria-hidden="true" className="size-4" />
        </IconButton>
      )}
      {MenuComponent ? (
        <MenuComponent
          anchor={anchorRef}
          open={isOpen}
          onOpenChange={setOpen}
          mode={mode}
          surface={surface}
          activeLocale={activeLocale}
          storedLocale={storedLocale}
          displayLocale={displayLocale}
        />
      ) : null}
    </>
  )
}

export function LanguageSwitcherButton({
  surface = "user_settings_header",
  ...props
}: Omit<SharedSwitcherProps, "hidden">) {
  return <LanguageSwitcherShell variant="compact" mode="preference" surface={surface} {...props} />
}

export function LandingLanguageToggle({
  surface = "landing_nav",
  ...props
}: SharedSwitcherProps) {
  return <LanguageSwitcherShell variant="icon" mode="public-route" surface={surface} {...props} />
}
