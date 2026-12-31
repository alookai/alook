import {
  community_settings_channels_deleted_user,
} from "#paraglide/messages/community_settings_channels_deleted_user"
import { avatarInitial } from "@/lib/community/media/avatar"
import { deriveBotRuntimeState } from "@/lib/community/bots/bot-activity-status"
import type { CommunityProfile } from "@/lib/community/models/people"

export function readCommunityProfile(
  profile: CommunityProfile | undefined,
  userId: string,
) {
  const name = profile?.name ?? community_settings_channels_deleted_user()
  const presence = profile?.presence ?? "offline" as const
  const botRuntime = profile?.kind === "bot"
    ? deriveBotRuntimeState(profile, presence)
    : null
  return {
    id: userId,
    name,
    discriminator: profile?.discriminator ?? "",
    avatar: profile?.avatar ?? avatarInitial(name),
    avatarVersion: profile?.avatarVersion ?? 0,
    aboutMe: profile?.aboutMe ?? "",
    statusEmoji: botRuntime ? botRuntime.statusEmoji : profile?.statusEmoji,
    statusText: botRuntime ? botRuntime.statusText : profile?.statusText,
    presence,
  }
}
