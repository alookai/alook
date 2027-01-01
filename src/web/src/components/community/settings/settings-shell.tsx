"use client"

import { community_settings_close_tooltip } from "#paraglide/messages/community_settings_close_tooltip"
import { cn } from "@/lib/utils"
import type { LucideIcon } from "lucide-react"
import { Fragment, type ComponentProps, type ReactNode } from "react"
import { X } from "@/components/icons/lucide";
import styles from "./settings-shell.module.css"
import { IconButton } from "@/components/ui/icon-button"
import { ScrollAreaContent, ScrollAreaRoot, ScrollAreaViewport, ScrollBar } from "@/components/ui/scroll-area"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { useBreakpoint } from "@/hooks/use-mobile"
import { tid } from "@/lib/community/testids"
import {
  SETTINGS_NAV_CLASS,
  SETTINGS_NAV_FOOTER_CLASS,
  SETTINGS_NAV_LABEL_CLASS,
  SETTINGS_TAB_CLASS,
  SETTINGS_TABS_LIST_CLASS,
} from "./settings-navigation"

export type SettingsShellTab<Value extends string> = {
  value: Value
  label: string
  icon: LucideIcon
  groupLabel?: string
}

export function SettingsShellPanel(
  props: Omit<ComponentProps<typeof TabsContent>, "keepMounted"> & {
    /** Let the content fill the panel height so empty and error states center vertically. */
    fill?: boolean
  },
) {
  const { children, fill = false, ...rest } = props
  if (fill) rest.className = cn("flex min-h-full flex-col", rest.className)
  // One content column for every settings tab, so the left edge and width
  // never move when you switch tabs (QA #20).
  return <TabsContent {...rest} keepMounted><div data-slot="settings-panel-column" className={cn("mx-auto h-full w-full max-w-xl", fill && "flex flex-1 flex-col")}>{children}</div></TabsContent>
}

export function SettingsShell<Value extends string>({
  value,
  onValueChange,
  label,
  title,
  titleId,
  tabs,
  onClose,
  headerActions,
  navFooter,
  disabled = false,
  children,
}: {
  value: Value
  onValueChange: (value: Value) => void
  label: string
  titleId?: string
  title: ReactNode
  tabs: SettingsShellTab<Value>[]
  onClose: () => void
  headerActions?: ReactNode
  navFooter?: ReactNode
  disabled?: boolean
  children: ReactNode
}) {
  const breakpoint = useBreakpoint()

  return (
    <Tabs
      orientation={breakpoint === "mobile" ? "horizontal" : "vertical"}
      value={value}
      onValueChange={(nextValue) => onValueChange(nextValue as Value)}
      className={`grid min-h-0 w-full flex-1 gap-0 alook-rounded-inherit ${styles.shell}`}
      data-testid={tid.settingsShell}
      data-alook="settings-shell"
    >
      <header
        data-alook="settings-header"
        className="col-start-1 row-start-1 flex h-16 min-w-0 items-center gap-2 px-4 sm:col-start-2 sm:px-8"
      >
        {/* The title sits on the same column edge as the panel content (QA #20). */}
        <div className="min-w-0 flex-1"><h1 id={titleId} className="mx-auto w-full max-w-xl truncate text-lg font-medium tracking-tight">{title}</h1></div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-1.5">
          {headerActions}
          <IconButton
            variant="ghost"
            size="icon-sm"
            className="size-11 sm:size-8"
            onClick={onClose}
            disabled={disabled}
            tooltip={community_settings_close_tooltip()}
            data-testid={tid.settingsClose}
          >
            <X className="size-4" />
          </IconButton>
        </div>
      </header>

      <ScrollAreaRoot
        render={<nav />}
        style={{ background: "var(--settings-frame, var(--sidebar))" }}
        data-testid={tid.settingsNav}
        data-alook="settings-nav"
        className="col-start-1 row-start-2 min-h-0 min-w-0 sm:row-span-2 sm:row-start-1"
      >
        <ScrollAreaViewport className="overflow-x-clip overscroll-contain sm:overflow-y-auto">
          <ScrollAreaContent className={SETTINGS_NAV_CLASS}>
            <div className={SETTINGS_NAV_LABEL_CLASS} data-testid={tid.settingsLabel}>{label}</div>
            <TabsList className={SETTINGS_TABS_LIST_CLASS}>
              {tabs.map(({ value: tabValue, label: tabLabel, icon: Icon, groupLabel }, index) => (
                <Fragment key={tabValue}>
                  {groupLabel ? (
                    <div
                      role="presentation"
                      aria-hidden="true"
                      className={cn(
                        "hidden select-none text-xs font-medium tracking-wide text-muted-foreground/80 sm:block sm:w-full sm:px-2 sm:pb-1",
                        index === 0 ? "sm:pt-0" : "sm:pt-3",
                      )}
                    >
                      {groupLabel}
                    </div>
                  ) : null}
                  <TabsTrigger
                    value={tabValue}
                    disabled={disabled}
                    className={SETTINGS_TAB_CLASS}
                    data-testid={tid.settingsTab(tabValue)}
                  >
                    <Icon className="size-4" />
                    <span className="sr-only whitespace-nowrap sm:not-sr-only">{tabLabel}</span>
                  </TabsTrigger>
                </Fragment>
              ))}
            </TabsList>
            {navFooter ? (
              <div className={SETTINGS_NAV_FOOTER_CLASS}>{navFooter}</div>
            ) : null}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollAreaRoot>

      <ScrollAreaRoot data-alook="settings-content" className="col-start-1 row-start-3 min-h-0 min-w-0 rounded-t-none bg-background sm:col-start-2 sm:row-start-2 sm:rounded-tl-xl sm:rounded-bl-none">
        <ScrollAreaViewport
          data-testid={tid.settingsContent}
          className="overflow-x-clip overflow-y-auto overscroll-contain"
        >
          <ScrollAreaContent className="min-h-full px-4 pt-6 pb-4 sm:p-8 sm:pt-4 has-[>[data-slot=tabs-content][class~='h-full']:not([hidden])]:h-full">
            {children}
          </ScrollAreaContent>
        </ScrollAreaViewport>
        <ScrollBar />
      </ScrollAreaRoot>
    </Tabs>
  )
}
