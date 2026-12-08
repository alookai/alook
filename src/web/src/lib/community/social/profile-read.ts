import { avatarInitial } from "@/lib/community/media/avatar"
import type { CommunityProfile } from "@/lib/community/models/people"

export function readCommunityProfile(
  profile: CommunityProfile | undefined,
  userId: string,
) {
  const name = profile?.name ?? "Deleted user"
  return {
    id: userId,
    name,
    discriminator: profile?.discriminator ?? "",
    avatar: profile?.avatar ?? avatarInitial(name),
    avatarVersion: profile?.avatarVersion ?? 0,
    aboutMe: profile?.aboutMe ?? "",
    statusEmoji: profile?.statusEmoji,
    statusText: profile?.statusText,
    presence: profile?.presence ?? "offline" as const,
  }
}
