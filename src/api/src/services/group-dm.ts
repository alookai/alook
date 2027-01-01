import { MAX_GROUP_DM_NAME_LENGTH, type ApiErrorParams } from "@alook/shared"
import { queries, type Database } from "@alook/shared/db"
import { createCommunityMessage } from "./message-create"
import type { ApiDispatchDeps } from "./message-dispatcher"

export type ApiGroupDmNameResult =
  | { ok: true; value: string | null }
  | { ok: false; status: 400; code: string; error: string; params?: ApiErrorParams }

export function parseGroupDmName(raw: unknown): ApiGroupDmNameResult {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  if (typeof raw !== "string") {
    return {
      ok: false,
      status: 400,
      code: "group_dm_name_invalid",
      error: "name must be a string or null",
    }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }
  if (trimmed.length > MAX_GROUP_DM_NAME_LENGTH) {
    return {
      ok: false,
      status: 400,
      code: "group_dm_name_too_long",
      error: `name must be <= ${MAX_GROUP_DM_NAME_LENGTH} characters`,
      params: { max: MAX_GROUP_DM_NAME_LENGTH },
    }
  }
  return { ok: true, value: trimmed }
}

export type ApiInviteeValidationResult =
  | { ok: true; users: Awaited<ReturnType<typeof queries.user.getUsersByIdsInternal>> }
  | { ok: false; status: 400 | 403 | 404; code: string; error: string }

export async function validateGroupDmInvitees(
  db: Database,
  inviterId: string,
  targetUserIds: readonly string[],
): Promise<ApiInviteeValidationResult> {
  const uniqueIds = [...new Set(targetUserIds.filter((uid) => uid && uid !== inviterId))]
  if (uniqueIds.length === 0) {
    return {
      ok: false,
      status: 400,
      code: "group_dm_members_required",
      error: "at least one other member is required",
    }
  }

  const batch = await queries.communityFriendship.checkFriendshipRelationsBatch(
    db,
    inviterId,
    uniqueIds,
  )
  for (const targetId of uniqueIds) {
    const target = batch.usersById.get(targetId)
    if (!target || target.deletedAt) {
      return { ok: false, status: 404, code: "user_not_found", error: "user not found" }
    }
  }
  for (const targetId of uniqueIds) {
    if (batch.blockedTargetIds.has(targetId)) {
      return { ok: false, status: 403, code: "blocked", error: "blocked" }
    }
    if (!batch.acceptedTargetIds.has(targetId)) {
      return {
        ok: false,
        status: 403,
        code: "group_dm_invitee_not_allowed",
        error: "you can only invite accepted friends or your own bots",
      }
    }
  }
  return { ok: true, users: uniqueIds.map((id) => batch.usersById.get(id)!) }
}

export async function postGroupDmSystemMessage(
  deps: ApiDispatchDeps,
  params: {
    channelId: string
    authorId: string
    authorKind?: "human" | "bot"
    content: string
  },
): Promise<{ createdAt: string; content: string } | null> {
  const res = await createCommunityMessage(deps, {
    authorId: params.authorId,
    authorKind: params.authorKind ?? "human",
    target: { kind: "group_dm", channelId: params.channelId },
    type: "system",
    body: { content: params.content },
    source: "web",
  })
  if (!res.ok) return null
  return { createdAt: res.row.createdAt, content: params.content }
}
