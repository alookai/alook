"use client"

import * as m from "#paraglide/messages"
import { useId } from "react"
import { ExternalLink } from "@/components/icons/lucide"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { useDesktopAutostart } from "@/hooks/community/use-desktop-autostart"
import type {
  DesktopAutostartController,
  DesktopAutostartStatus,
} from "@/lib/desktop-autostart"
import { tid } from "@/lib/community/testids"

function descriptionForStatus(
  status: DesktopAutostartStatus | undefined,
  loading: boolean,
): string {
  if (loading) {
    return m.community_settings_startup_launch_desc()
  }
  if (!status || !status.supported) {
    if (status?.unsupportedReason === "uninstalled_location") {
      return m.community_settings_startup_unsupported_location_desc()
    }
    if (status?.unsupportedReason === "shell_outdated") {
      return m.community_settings_startup_unsupported_update_desc()
    }
    return m.community_settings_startup_unsupported_desc()
  }
  if (status.requiresApproval) {
    return m.community_settings_startup_approval_desc()
  }
  if (status.disabledBySystem) {
    return m.community_settings_startup_disabled_by_os_desc()
  }
  return m.community_settings_startup_launch_desc()
}

export function DesktopStartupSettings({
  controller,
  initialStatus,
}: {
  controller?: DesktopAutostartController
  initialStatus?: DesktopAutostartStatus
}) {
  const labelId = useId()
  const descriptionId = useId()
  const {
    status,
    loading,
    pending,
    openingSettings,
    setEnabled,
    openSystemSettings,
  } = useDesktopAutostart({ controller, initialStatus })

  const description = descriptionForStatus(status, loading)
  const switchDisabled = loading || pending || !status?.supported
  const showOpenSettings = Boolean(
    status?.supported
    && status.canOpenOsSettings
    && (status.requiresApproval || status.disabledBySystem),
  )

  return (
    <div
      data-testid={tid.settingsDesktopStartupPanel}
      className="@container flex min-h-full w-full flex-col"
    >
      <div
        className={
          "grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 gap-y-3 "
          + "@sm:flex @sm:items-center @sm:gap-4"
        }
      >
        <div className="col-start-1 row-start-1 min-w-0 flex-1 space-y-1">
          <div id={labelId} className="text-sm font-medium text-foreground">
            <span>{m.community_settings_startup_launch_label()}</span>
          </div>
          <p
            id={descriptionId}
            data-testid={tid.settingsDesktopStartupStatus}
            className="text-xs leading-relaxed text-muted-foreground"
          >
            <span>{description}</span>
          </p>
        </div>

        {showOpenSettings ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={tid.settingsDesktopStartupOpenSettings}
            className="col-start-1 row-start-2 w-fit shrink-0 gap-1.5"
            disabled={openingSettings || pending}
            onClick={openSystemSettings}
          >
            <span>
              {openingSettings
                ? m.common_state_opening()
                : m.community_settings_startup_open_settings()}
            </span>
            <ExternalLink className="size-3.5 text-muted-foreground" aria-hidden="true" />
          </Button>
        ) : null}

        <Switch
          checked={Boolean(status?.enabled)}
          disabled={switchDisabled}
          aria-labelledby={labelId}
          aria-describedby={descriptionId}
          data-testid={tid.settingsDesktopStartupSwitch}
          className="col-start-2 row-start-1 mt-0.5 shrink-0 @sm:mt-0"
          onCheckedChange={setEnabled}
        />
      </div>
    </div>
  )
}
