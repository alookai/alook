export type SettingsSection =
  | "overview"
  | "trust"
  | "theme"
  | "channels"
  | "members"
  | "invites"
  | "notifications"
  | "bot-privacy"
  | "appearance"

export function serverNotificationActorDescription({
  serverName,
  botName,
}: {
  serverName?: string
  botName?: string | null
}) {
  const scope = serverName ? serverName : "this server"
  if (botName) {
    return `Only affects when ${botName} wakes up in ${scope}. Does not change your personal alerts.`
  }
  return `Only affects your personal alerts in ${scope}. Does not change your bots or other members.`
}
