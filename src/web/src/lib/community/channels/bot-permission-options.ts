import type { ChannelBotDefaultPermission } from "@alook/shared"

export const CHANNEL_BOT_PERMISSION_OPTIONS: {
  value: ChannelBotDefaultPermission
  label: string
  desc: string
}[] = [
  { value: "write", label: "Can read & write", desc: "Server bots can read and post here" },
  { value: "read", label: "Read-only", desc: "Server bots can read and react here" },
  { value: "none", label: "No access", desc: "Hidden from bots unless granted access" },
]
