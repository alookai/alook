"use client"

import { useId } from "react"
import { Switch } from "@/components/ui/switch"
import { useWebNotificationSettings } from "@/hooks/community/use-web-notification-settings"
import type { WebNotificationSettingsSnapshot } from "@/lib/community/notifications/web-system-notification"
import { tid } from "@/lib/community/testids"

function statusHintForSnapshot(snapshot: WebNotificationSettingsSnapshot): string {
  if (snapshot.support === "ios_install_required") {
    return "Add Alook to your Home Screen to enable notifications."
  }
  if (snapshot.support === "unsupported" || snapshot.support === "native") {
    return "Browser notifications are not supported in this browser."
  }
  if (snapshot.permission === "denied") {
    return "Blocked in browser settings."
  }
  if (snapshot.enabled) {
    return "Enabled for this browser."
  }
  return "Off. Turning this on asks your browser for permission."
}

export function WebNotificationSettings({
  userId,
  initialSnapshot,
}: {
  userId: string | null
  initialSnapshot?: WebNotificationSettingsSnapshot
}) {
  const labelId = useId()
  const descriptionId = useId()
  const { snapshot, pending, setEnabled } = useWebNotificationSettings(userId, initialSnapshot)
  const disabled =
    pending
    || !userId
    || snapshot.support !== "supported"
    || snapshot.permission === "denied"
  const statusHint = statusHintForSnapshot(snapshot)

  return (
    <div
      data-testid={tid.settingsWebNotificationsPanel}
      className="flex min-h-full w-full flex-col"
    >
      <section className="space-y-3">
        <div className="space-y-1">
          <h2 className="text-base font-medium tracking-tight">Browser notifications</h2>
          <p className="text-sm text-muted-foreground">
            Get alerts for new messages while Alook is open in your browser.
          </p>
        </div>
        <div className="flex items-center justify-between gap-4 pt-2">
          <div className="min-w-0 space-y-1">
            <div id={labelId} className="text-sm font-medium">
              Enable browser notifications
            </div>
            <p id={descriptionId} className="text-xs text-muted-foreground">
              Muted channels and mention-only rules still apply.
            </p>
          </div>
          <Switch
            checked={snapshot.enabled}
            disabled={disabled}
            aria-labelledby={labelId}
            aria-describedby={descriptionId}
            data-testid={tid.settingsWebNotificationsSwitch}
            className="shrink-0"
            onCheckedChange={(checked) => {
              void setEnabled(checked)
            }}
          />
        </div>
        <p
          data-testid={tid.settingsWebNotificationsStatus}
          className="text-xs text-muted-foreground"
        >
          <span>{statusHint}</span>
        </p>
      </section>
    </div>
  )
}
