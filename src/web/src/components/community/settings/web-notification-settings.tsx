"use client"

import * as m from "#paraglide/messages"
import { useId } from "react"
import { Switch } from "@/components/ui/switch"
import { useNotificationPreferences } from "@/hooks/community/use-notification-preferences"
import { useWebNotificationSettings } from "@/hooks/community/use-web-notification-settings"
import type { WebNotificationSettingsSnapshot } from "@/lib/community/notifications/web-system-notification"
import { tid } from "@/lib/community/testids"

function descriptionForSnapshot(snapshot: WebNotificationSettingsSnapshot): string {
  if (snapshot.support === "ios_install_required") {
    return m.community_settings_web_notif_ios_install()
  }
  if (snapshot.support === "unsupported" || snapshot.support === "native") {
    return m.community_settings_web_notif_unsupported()
  }
  if (snapshot.permission === "denied") {
    return m.community_settings_web_notif_blocked()
  }
  return m.community_settings_notifications_browser_desc()
}

function BrowserNotificationRow({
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
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0 space-y-1">
        <div id={labelId} className="text-sm font-medium text-foreground">
          {m.community_settings_notifications_browser_label()}
        </div>
        <p
          id={descriptionId}
          data-testid={tid.settingsWebNotificationsStatus}
          className="text-xs leading-relaxed text-muted-foreground"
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
  )
}

export function WebNotificationSettings({
  userId,
  initialSnapshot,
  webNotificationsEnabled = true,
  initialBotMemoryUpdatesEnabled,
}: {
  userId: string | null
  initialSnapshot?: WebNotificationSettingsSnapshot
  webNotificationsEnabled?: boolean
  initialBotMemoryUpdatesEnabled?: boolean
}) {
  const botMemoryLabelId = useId()
  const botMemoryDescriptionId = useId()
  const {
    notifyBotMemoryUpdates,
    pending: botMemoryPending,
    setNotifyBotMemoryUpdates,
  } = useNotificationPreferences(userId, initialBotMemoryUpdatesEnabled)

  return (
    <div
      data-testid={tid.settingsWebNotificationsPanel}
      className="flex min-h-full w-full flex-col gap-5"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 space-y-1">
          <div id={botMemoryLabelId} className="text-sm font-medium text-foreground">
            {m.community_settings_notifications_bot_memory_label()}
          </div>
          <p
            id={botMemoryDescriptionId}
            className="text-xs leading-relaxed text-muted-foreground"
          >
            {m.community_settings_notifications_bot_memory_desc()}
          </p>
        </div>
        <Switch
          checked={notifyBotMemoryUpdates}
          disabled={!userId || botMemoryPending}
          aria-labelledby={botMemoryLabelId}
          aria-describedby={botMemoryDescriptionId}
          data-testid={tid.settingsBotMemoryNotificationsSwitch}
          className="shrink-0"
          onCheckedChange={setNotifyBotMemoryUpdates}
        />
      </div>
      {webNotificationsEnabled ? (
        <BrowserNotificationRow
          userId={userId}
          initialSnapshot={initialSnapshot}
        />
      ) : null}
    </div>
  )
}
