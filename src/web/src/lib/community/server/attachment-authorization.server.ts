import { queries, type Database } from "@alook/shared/db"
import type { CommunityActor } from "@/lib/middleware/community-actor"

export async function authorizeAttachment(actor: CommunityActor, db: Database, attachmentId: string) {
  if (actor.kind === "work_thread_machine") {
    const row = await queries.communityWorkThread.getWorkThreadAttachmentById(db, actor.workThreadId, attachmentId)
    return row ? { ok: true as const, row } : { ok: false as const }
  }
  const row = await queries.communityAttachment.getReadableAttachmentById(db, attachmentId, actor.userId)
  return row ? { ok: true as const, row } : { ok: false as const }
}
