import { COMMUNITY_BOT_DESCRIPTION_MAX, COMMUNITY_BOT_NAME_MAX } from "@ameyateams/shared"

export function isBotIdentityOverLimit(name: string, description: string): boolean {
  return name.length > COMMUNITY_BOT_NAME_MAX || description.length > COMMUNITY_BOT_DESCRIPTION_MAX
}
