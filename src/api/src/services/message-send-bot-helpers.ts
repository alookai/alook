import { buildDecisionCardEmbed, DECISION_CARD_MESSAGE_TYPE, formatDecisionCardSummary, formatHandle, parseNameAndTag, toDecisionCardAgentPayload, type AgentWakeCommand, type DecisionCardAgentPayload, type DecisionCardAssignee, type DecisionCardInput } from "@alook/shared"
import { queries, withD1Retry, type Database } from "@alook/shared/db"
import type { ApiMessageTarget } from "./message-create"
import {
  resolvePrefetchedLocalWakes,
  type ApiDispatchDeps,
  type ApiLocalWakePrefetch,
} from "./message-dispatcher"
import { readCommunityResourceProfiles } from "./message-payload"
import type { ApiRateLimitEnv } from "./rate-limit"

export interface ApiMessageSendEnv extends ApiRateLimitEnv {
  COMMUNITY_MEDIA?: R2Bucket
}

export interface ApiMessageSendDeps extends ApiDispatchDeps {
  env: ApiDispatchDeps["env"] & ApiMessageSendEnv
}

function normalizeDocEtag(etag: string): string {
  return etag.trim().replace(/^W\//, "").replace(/^"+|"+$/g, "")
}

async function headDocMetadataFromR2(
  env: Pick<ApiMessageSendEnv, "COMMUNITY_MEDIA">,
  pageId: string,
): Promise<{ etag: string; excerpt?: string; title?: string } | null> {
  if (!env.COMMUNITY_MEDIA) return null
  const head = await env.COMMUNITY_MEDIA.head(`docs/${pageId}/content.md`)
  if (!head) return null
  const meta = head.customMetadata ?? {}
  return {
    etag: normalizeDocEtag(head.etag || head.httpEtag || ""),
    ...(meta.excerpt ? { excerpt: meta.excerpt } : {}),
    ...(meta.title ? { title: meta.title } : {}),
  }
}

export async function preparePagePublication(
  db: Database,
  botId: string,
  pageId: string,
  env?: Pick<ApiMessageSendEnv, "COMMUNITY_MEDIA">,
  targetChannelId?: string,
) {
  const page = await queries.communityPage.getHouseholdResource(db, pageId, botId)
  if (!page) return { ok: false as const, status: 404, error: "Page not found" }
  if (targetChannelId !== undefined) {
    const allowed = await queries.communityPage.canBotPublishPageToChannel(db, {
      pageId: page.id,
      botId,
      targetChannelId,
    })
    if (!allowed) {
      return {
        ok: false as const,
        status: 403,
        error: queries.communityPage.BOT_PAGE_PUBLISH_FORBIDDEN_ERROR,
      }
    }
  }
  const hasDocExcerpt = page.type === "docs" || page.type === "dashboard"
  const docMeta = hasDocExcerpt && env ? await headDocMetadataFromR2(env, page.id) : null
  const embed = {
    kind: "alook_page" as const,
    id: page.id,
    type: page.type,
    title: page.title,
    ...(docMeta?.excerpt ? { excerpt: docMeta.excerpt } : {}),
  }
  return {
    ok: true as const,
    embeds: JSON.stringify([embed]),
    statements: (messageId: string) => [
      queries.communityPage.pageBindingStatement(db, {
        id: page.id,
        messageId,
        authorId: botId,
        ...(targetChannelId !== undefined ? { botPublishTargetChannelId: targetChannelId } : {}),
      }),
    ],
  }
}

export type ApiPreparedBotDecisionCard =
  | {
      ok: true
      content: string
      embeds: string
      type: typeof DECISION_CARD_MESSAGE_TYPE
      explicitMentionedUserIds: string[]
      questionPayload: DecisionCardAgentPayload
    }
  | { ok: false; status: 400; error: string }

function parseMentionHandle(
  raw: string,
): { name: string; discriminator: string; key: string } | null {
  const trimmed = raw.trim()
  const withoutAt = trimmed.startsWith("@") ? trimmed.slice(1) : trimmed
  const parsed = parseNameAndTag(withoutAt)
  if (!parsed) return null
  return {
    name: parsed.name,
    discriminator: parsed.discriminator,
    key: `${parsed.name.toLowerCase()}#${parsed.discriminator}`,
  }
}

export async function prepareBotDecisionCard(
  db: Database,
  target: ApiMessageTarget,
  question: DecisionCardInput,
): Promise<ApiPreparedBotDecisionCard> {
  if (target.kind === "forum") {
    return {
      ok: false,
      status: 400,
      error: "decision cards cannot open a forum post; send inside the post thread instead",
    }
  }

  let assignees: DecisionCardAssignee[] = []
  let explicitMentionedUserIds: string[] = []

  if (target.kind === "dm" || (target.kind === "thread" && target.dmOtherUserId && !question.mentions?.length)) {
    const peerId = target.kind === "dm" ? target.otherUserId : target.dmOtherUserId!
    const profiles = await withD1Retry(
      () => readCommunityResourceProfiles(db, [peerId], { kind: "dm", viewerId: "" }),
      { route: "decision-card:dm-peer" },
    )
    const peer = profiles[0]
    const handle =
      peer?.name && peer.discriminator
        ? formatHandle(peer.name, peer.discriminator)
        : peerId
    assignees = [{ userId: peerId, handle }]
    if (target.kind === "thread") explicitMentionedUserIds = [peerId]
  } else if (question.mentions && question.mentions.length > 0) {
    const parsedMentions: Array<{ raw: string; name: string; discriminator: string; key: string }> =
      []
    for (const rawMention of question.mentions) {
      const parsed = parseMentionHandle(rawMention)
      if (!parsed) {
        return {
          ok: false,
          status: 400,
          error: `mention "${rawMention}" must be a handle like "@alice#0001"`,
        }
      }
      parsedMentions.push({ raw: rawMention, ...parsed })
    }

    const isGroupScoped =
      target.kind === "group_dm" || (target.kind === "thread" && target.serverId === null)
    const groupAnchorId = target.kind === "thread" ? target.parentChannelId : target.channelId
    const candidates = await withD1Retry(
      () =>
        isGroupScoped
          ? queries.communityGroupDm.findGroupDmMembersByHandles(db, groupAnchorId, parsedMentions)
          : queries.communityMember.findServerMembersByHandles(
              db,
              target.serverId!,
              parsedMentions,
            ),
      { route: "decision-card:find-members-by-handles" },
    )
    const visibleUserIds = await withD1Retry(
      () =>
        queries.communityChannel.filterChannelVisibleUserIds(
          db,
          target.channelId,
          candidates.map((candidate) => candidate.userId),
        ),
      { route: "decision-card:filter-channel-visible" },
    )

    const byHandle = new Map<string, DecisionCardAssignee>()
    for (const member of candidates) {
      if (!visibleUserIds.has(member.userId)) continue
      const handle = formatHandle(member.userName, member.discriminator)
      const key = handle.toLowerCase()
      if (!byHandle.has(key)) byHandle.set(key, { userId: member.userId, handle })
    }

    const seen = new Set<string>()
    for (const mention of parsedMentions) {
      const match = byHandle.get(mention.key)
      if (!match) {
        return {
          ok: false,
          status: 400,
          error: `mention "${mention.raw}" is not a member of this channel`,
        }
      }
      if (!seen.has(match.userId)) {
        seen.add(match.userId)
        assignees.push(match)
      }
    }
    explicitMentionedUserIds = assignees.map((assignee) => assignee.userId)
  }

  const embed = buildDecisionCardEmbed(question, assignees)
  return {
    ok: true,
    content: formatDecisionCardSummary(embed),
    embeds: JSON.stringify([embed]),
    type: DECISION_CARD_MESSAGE_TYPE,
    explicitMentionedUserIds,
    questionPayload: toDecisionCardAgentPayload(embed),
  }
}

export function resolveBotLocalWakes(
  db: Database,
  botUserId: string,
  messageId: string,
  localMachineId?: string,
  verifiedBotBinding?: { machineId: string; isActive: boolean },
  authorKind: "bot" | "human" = "bot",
  prefetched?: ApiLocalWakePrefetch,
): Promise<AgentWakeCommand[] | undefined> {
  return resolvePrefetchedLocalWakes(
    db,
    messageId,
    localMachineId,
    prefetched,
    async () => {
      if (authorKind === "human") {
        return Boolean(await queries.communityMachine.getMachineByIdForUser(db, botUserId, localMachineId!))
      }
      const binding = verifiedBotBinding ?? (await queries.communityBot.getBotBinding(db, botUserId))
      return Boolean(binding?.isActive && binding.machineId === localMachineId)
    },
    "bot_local_wakes_failed",
  )
}
