import * as m from "#paraglide/messages"

export function getPrivateCategoryLabel(): string {
  return m.community_channels_category_private()
}

export function getPrivateCategoryDesc(): string {
  return m.community_channels_category_private_desc()
}

export function getPrivateCategoryLockedSuffix(): string {
  return m.community_channels_category_private_locked()
}
