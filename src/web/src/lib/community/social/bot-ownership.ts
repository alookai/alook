import type { CommunityProfile } from "@/lib/community/models/people"

export function isViewerOwnedBotProfile(
  profile: Pick<CommunityProfile, "kind" | "ownerUserId" | "ownedByViewer"> | null | undefined,
  viewerId: string | null | undefined,
): boolean {
  if (profile?.kind !== "bot") return false
  return profile.ownedByViewer === true || (Boolean(viewerId) && profile.ownerUserId === viewerId)
}
