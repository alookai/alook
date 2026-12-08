import { queries, visibilityIsDmParticipant, type Database } from "@alook/shared"
import { requireMessageSurfaceCommunicationAccess } from "./permissions.server"

export async function pageAccessRole(db: Database, artifactId: string, subject: string) {
  if (subject.startsWith("public:")) {
    const page = await queries.communityPage.getPageByArtifactIdForPublicCheck(db, artifactId)
    return (await queries.communityPage.matchesPublicShareSubject(page?.publicShareToken, subject)) ? "viewer" : null
  }
  const context = typeof queries.communityPage.getPageAccessContext === "function"
    ? await queries.communityPage.getPageAccessContext(db, artifactId, subject)
    : {
        page: await queries.communityPage.getReadableResource(db, artifactId, subject, "artifactId"),
        channels: null,
        isHouseholdMember: false,
      }
  if (!context.page) return null
  if (context.isHouseholdMember || context.page.ownerUserId === subject || context.page.botId === subject) return "editor"
  const channels = context.channels ?? await queries.communityPage.listReadablePageChannels(db, artifactId, subject)
  if (channels.some((entry) => entry.channelType !== undefined && !visibilityIsDmParticipant(entry.channelType))) {
    return "editor"
  }
  for (const { channelId } of channels) {
    if ((await requireMessageSurfaceCommunicationAccess(db, channelId, subject)).ok) return "editor"
  }
  return "viewer"
}
