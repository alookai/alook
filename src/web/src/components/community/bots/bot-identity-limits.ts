import { COMMUNITY_BOT_DESCRIPTION_MAX, COMMUNITY_BOT_NAME_MAX } from "@ameyateams/shared"

export const BOT_DESCRIPTION_SOFT_MAX = 2000

export function isBotIdentityOverLimit(name: string, description: string): boolean {
  return name.length > COMMUNITY_BOT_NAME_MAX || description.length > COMMUNITY_BOT_DESCRIPTION_MAX
}

export function isBotDescriptionLong(description: string): boolean {
  return description.length > BOT_DESCRIPTION_SOFT_MAX
}
