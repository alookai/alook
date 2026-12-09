export type SettingsSection =
  | "overview"
  | "trust"
  | "channels"
  | "members"
  | "invites"

export function serverNotificationSettingsDescription(serverName?: string) {
  return serverName
    ? `Only affects you and your bots in ${serverName}. Other members manage their own notifications.`
    : "Only affects you and your bots in this server. Other members manage their own notifications."
}
