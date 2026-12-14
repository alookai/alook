import { NextRequest } from "next/server"
import { withAuth } from "@/lib/middleware/auth-policy"
import { communityActorPolicy, rejectBot } from "@/lib/middleware/community-actor"
import { writeError, writeJSON } from "@/lib/middleware/helpers"
import { parseJsonBody } from "@/lib/middleware/route-guards"
import { getPrimaryDb } from "@/lib/db"
import { MAX_GROUP_DM_MEMBERS, WS_EVENTS } from "@alook/shared"
import { queries } from "@alook/shared/db"
import { broadcastToUserSafe } from "@/lib/community/server/fanout.server"
import {
  parseGroupDmName,
  postGroupDmSystemMessage,
  serializeGroupDmConversation,
  validateGroupDmInvitees,
} from "@/lib/community/server/group-dm.server"

export const POST = withAuth(communityActorPolicy(), async (req: NextRequest, ctx) => {
  const rejected = rejectBot(ctx.actor)
  if (rejected) return rejected

  const [body, bodyErr] = await parseJsonBody<{ memberIds?: unknown; name?: unknown }>(req)
  if (bodyErr) return bodyErr

  if (!Array.isArray(body.memberIds) || body.memberIds.some((id) => typeof id !== "string")) {
    return writeError("memberIds must be an array of user ids", 400)
  }

  const creatorId = ctx.actor.userId
  const uniqueInvitees = [...new Set(body.memberIds.map((id) => id.trim()).filter((id) => id && id !== creatorId))]
  if (uniqueInvitees.length === 0) {
    return writeError("at least one other member is required", 400)
  }
  if (uniqueInvitees.length > MAX_GROUP_DM_MEMBERS - 1) {
    return writeError(`group chat supports at most ${MAX_GROUP_DM_MEMBERS} members`, 400)
  }

  const parsedName = parseGroupDmName(body.name)
  if (!parsedName.ok) return writeError(parsedName.error, parsedName.status)

  const db = getPrimaryDb(ctx.env.DB)
  const validation = await validateGroupDmInvitees(db, creatorId, uniqueInvitees)
  if (!validation.ok) return writeError(validation.error, validation.status)

  const created = await queries.communityGroupDm.createGroupDM(db, {
    creatorId,
    memberIds: uniqueInvitees,
    name: parsedName.value,
  })

  const addedNames = validation.users.map((u) => u.name).filter(Boolean).join(", ")
  const sysContent = addedNames ? `Created the group and added ${addedNames}` : "Created the group"
  const sysMsg = await postGroupDmSystemMessage(db, {
    channelId: created.id,
    authorId: creatorId,
    authorKind: ctx.actor.kind,
    content: sysContent,
  })

  const allMemberIds = [creatorId, ...uniqueInvitees]
  await Promise.all(
    allMemberIds.map((memberId) =>
      broadcastToUserSafe(memberId, {
        type: WS_EVENTS.CHANNEL_MEMBERSHIP_CHANGE,
        relation: "access",
        present: true,
        serverId: null,
        channelId: created.id,
        userId: memberId,
      }),
    ),
  )

  const membersWithMeta = await queries.communityGroupDm.listGroupDmMembersWithMeta(db, created.id)
  const lastMessageAt = sysMsg?.createdAt ?? created.lastMessageAt
  const conversation = serializeGroupDmConversation(
    {
      id: created.id,
      channel: {
        ...created,
        lastMessageAt,
        messageCount: sysMsg ? (created.messageCount ?? 0) + 1 : created.messageCount,
      },
      memberCount: membersWithMeta.length,
      memberPreviews: membersWithMeta.slice(0, 4),
      lastMessageAt,
      createdAt: created.createdAt,
      preview: sysMsg?.content ?? "",
    },
    creatorId,
  )

  return writeJSON({ conversation }, 201)
})
