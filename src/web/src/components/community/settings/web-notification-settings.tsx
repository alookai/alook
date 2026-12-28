"use client"

import { useId } from "react"
import { Switch } from "@/components/ui/switch"
import { useWebNotificationSettings } from "@/hooks/community/use-web-notification-settings"
import type { WebNotificationSettingsSnapshot } from "@/lib/community/notifications/web-system-notification"
import { tid } from "@/lib/community/testids"

function descriptionForSnapshot(snapshot: WebNotificationSettingsSnapshot): string {
  if (snapshot.support === "ios_install_required") {
    return "Add to Home Screen to enable."
  }
  if (snapshot.support === "unsupported" || snapshot.support === "native") {
    return "Not supported in this browser."
  }
  if (snapshot.permission === "denied") {
    return "Blocked in browser settings."
  }
  return "Alerts while Alook is open."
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
  const description = descriptionForSnapshot(snapshot)

  return (
    <div
      data-testid={tid.settingsWebNotificationsPanel}
      className="flex min-h-full w-full flex-col"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div id={labelId} className="text-sm font-medium">
            Browser notifications
          </div>
          <p
            id={descriptionId}
            data-testid={tid.settingsWebNotificationsStatus}
            className="text-xs text-muted-foreground"
          >
            <span>{description}</span>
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
    </div>
  )
}
