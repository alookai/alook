export type NotificationSettingEntry = {
  serverId?: string | null
  channelId?: string | null
  level: string
}

export type NotificationSettings = {
  raw: NotificationSettingEntry[]
  server: Record<string, string>
  channel: Record<string, string>
}

