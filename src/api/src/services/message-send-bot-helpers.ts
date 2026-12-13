import {
  buildDecisionCardEmbed,
  createLogger,
  DECISION_CARD_MESSAGE_TYPE,
  formatDecisionCardSummary,
  formatHandle,
  parseNameAndTag,
  queries,
  toDecisionCardAgentPayload,
  withD1Retry,
  type AgentWakeCommand,
  type CommunityAgentCursor,
  type CommunityCliAckResponse,
  type Database,
  type DecisionCardAgentPayload,
  type DecisionCardAssignee,
  type DecisionCardInput,
} from "@alook/shared"
import type { ApiMessageTarget } from "./message-create"
import {
  buildLocalMachineWakeCommands,
  type ApiDispatchDeps,
} from "./message-dispatcher"
import { readCommunityResourceProfiles } from "./message-payload"
import {
  requireChannelMember,
  requireDMAccess,
  requireMessageSurfaceAccess,
} from "./permissions"
import type { ApiRateLimitEnv } from "./rate-limit"
import { resolveTargetForMember } from "./resolve-ref"

const log = createLogger({ service: "api-community-message-send" })
const ACK_CONCURRENCY = 8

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
) {
  const page = await queries.communityPage.getReadableResource(db, pageId, botId)
  if (!page) return { ok: false as const, status: 404, error: "Page not found" }
  const docMeta = page.type === "docs" && env ? await headDocMetadataFromR2(env, page.id) : null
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
      queries.communityPage.pageBindingStatement(db, { id: page.id, messageId, authorId: botId }),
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
  if (target.kind === "work_thread") {
    return {
      ok: false,
      status: 400,
      error: "decision cards are not supported in work threads",
    }
  }

  let assignees: DecisionCardAssignee[] = []
  let explicitMentionedUserIds: string[] = []

  if (target.kind === "dm") {
    const profiles = await withD1Retry(() => readCommunityResourceProfiles(db, [target.otherUserId]), {
      route: "decision-card:dm-peer",
    })
    const peer = profiles[0]
    const handle =
      peer?.name && peer.discriminator
        ? formatHandle(peer.name, peer.discriminator)
        : target.otherUserId
    assignees = [{ userId: target.otherUserId, handle }]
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

type InboxAckFailure = CommunityCliAckResponse["failed"][number]
type AckCursorOutcome =
  | { ok: true; channel: string; channelId: string; seq: number }
  | { ok: false; failure: InboxAckFailure }
type ChannelAuthResolution =
  | { ok: true; channelId: string }
  | { ok: false; code: "unresolvable" | "forbidden" | "transient_error"; error: string }

function failAckOutcome(
  cursor: { channel: string; channelId?: string; seq: number },
  code: InboxAckFailure["code"],
  error: string,
): AckCursorOutcome {
  return {
    ok: false,
    failure: {
      channel: cursor.channel,
      ...(cursor.channelId ? { channelId: cursor.channelId } : {}),
      seq: cursor.seq,
      code,
      error,
    },
  }
}

async function runAckConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let nextIndex = 0
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (nextIndex < items.length) {
        const current = nextIndex++
        await worker(items[current]!)
      }
    }),
  )
}

export function mergeAckCursorResults(
  ...results: ReadonlyArray<CommunityCliAckResponse | null | undefined>
): CommunityCliAckResponse {
  const keyFor = (cursor: { channel: string; channelId?: string }) =>
    cursor.channelId ? `id:${cursor.channelId}` : `ref:${cursor.channel.trim().toLowerCase()}`
  const appliedByKey = new Map<string, CommunityAgentCursor>()
  const failed: InboxAckFailure[] = []

  for (const result of results) {
    if (!result) continue
    for (const cursor of result.applied) {
      const key = keyFor(cursor)
      const existing = appliedByKey.get(key)
      if (!existing || cursor.seq > existing.seq) {
        appliedByKey.set(key, {
          channel: cursor.channel,
          ...(cursor.channelId ? { channelId: cursor.channelId } : {}),
          seq: cursor.seq,
        })
      }
    }
    failed.push(...result.failed)
  }

  const seenFailed = new Set<string>()
  const filteredFailed = failed.filter((item) => {
    const key = keyFor(item)
    const appliedSeq = appliedByKey.get(key)?.seq ?? 0
    if (item.code === "transient_error" && appliedSeq >= item.seq) return false
    const dedupKey = `${key}\0${item.seq}\0${item.code}`
    if (seenFailed.has(dedupKey)) return false
    seenFailed.add(dedupKey)
    return true
  })
  return {
    ok: filteredFailed.length === 0,
    applied: [...appliedByKey.values()],
    failed: filteredFailed,
  }
}

async function resolveAckTargetAuth(
  db: Database,
  botUserId: string,
  target: { channel: string; channelId?: string },
  isolateTransientErrors: boolean,
): Promise<ChannelAuthResolution> {
  try {
    if (target.channelId) {
      const access = await requireMessageSurfaceAccess(db, target.channelId, botUserId)
      return access.ok
        ? { ok: true, channelId: target.channelId }
        : {
            ok: false,
            code: access.status === 404 ? "unresolvable" : "forbidden",
            error: access.error,
          }
    }
    const resolved = await resolveTargetForMember(db, botUserId, target.channel, {
      createDmIfMissing: false,
      createThreadIfMissing: false,
      callerKind: "bot",
    })
    if ("error" in resolved) return { ok: false, code: "unresolvable", error: resolved.message }
    const accessGate =
      resolved.kind === "dm"
        ? await requireDMAccess(db, resolved.channelId, botUserId)
        : await requireChannelMember(db, resolved.channelId, botUserId)
    return accessGate.ok
      ? { ok: true, channelId: resolved.channelId }
      : { ok: false, code: "forbidden", error: accessGate.error }
  } catch (err) {
    if (!isolateTransientErrors) throw err
    return {
      ok: false,
      code: "transient_error",
      error: err instanceof Error ? err.message : String(err),
    }
  }
}

export async function applyBotAckCursors(
  db: Database,
  botUserId: string,
  cursors: readonly CommunityAgentCursor[],
  options: { isolateTransientErrors?: boolean } = {},
): Promise<CommunityCliAckResponse> {
  const isolateTransientErrors = options.isolateTransientErrors === true
  if (cursors.length === 0) return { ok: true, applied: [], failed: [] }

  const resolutionKeyFor = (cursor: { channel: string; channelId?: string }) =>
    cursor.channelId ? `id:${cursor.channelId}` : `ref:${cursor.channel.trim().toLowerCase()}`
  const uniqueTargets = new Map<string, { channel: string; channelId?: string }>()
  for (const cursor of cursors) {
    const key = resolutionKeyFor(cursor)
    if (!uniqueTargets.has(key)) {
      uniqueTargets.set(key, { channel: cursor.channel, channelId: cursor.channelId })
    }
  }
  const channelResolutionByKey = new Map<string, ChannelAuthResolution>()

  await runAckConcurrency([...uniqueTargets.entries()], ACK_CONCURRENCY, async ([key, target]) => {
    channelResolutionByKey.set(
      key,
      await resolveAckTargetAuth(db, botUserId, target, isolateTransientErrors),
    )
  })

  const outcomes: Array<AckCursorOutcome | undefined> = new Array(cursors.length)
  const cursorsByChannelId = new Map<
    string,
    Array<{ index: number; channel: string; seq: number }>
  >()

  for (let index = 0; index < cursors.length; index += 1) {
    const cursor = cursors[index]!
    const resolution = channelResolutionByKey.get(resolutionKeyFor(cursor))!
    if (!resolution.ok) {
      outcomes[index] = failAckOutcome(cursor, resolution.code, resolution.error)
      continue
    }
    const group = cursorsByChannelId.get(resolution.channelId) ?? []
    group.push({ index, channel: cursor.channel, seq: cursor.seq })
    cursorsByChannelId.set(resolution.channelId, group)
  }

  await runAckConcurrency(
    [...cursorsByChannelId.entries()],
    ACK_CONCURRENCY,
    async ([channelId, group]) => {
      const scopeTarget = { channelId }
      for (const entry of group) {
        try {
          const bumped = await withD1Retry(
            () => queries.communityReadState.bumpReadCursor(db, botUserId, scopeTarget, entry.seq),
            { route: "community/users/me/inbox/ack:bump" },
          )
          outcomes[entry.index] = bumped
            ? { ok: true, channel: entry.channel, channelId, seq: entry.seq }
            : failAckOutcome(
                { ...entry, channelId },
                "no_such_seq",
                `no message with seq #${entry.seq} in ${entry.channel}`,
              )
        } catch (err) {
          if (!isolateTransientErrors) throw err
          outcomes[entry.index] = failAckOutcome(
            { ...entry, channelId },
            "transient_error",
            err instanceof Error ? err.message : String(err),
          )
        }
      }
    },
  )

  const applied: CommunityAgentCursor[] = []
  const failed: InboxAckFailure[] = []
  for (const outcome of outcomes) {
    if (!outcome) continue
    if (outcome.ok) {
      applied.push({ channel: outcome.channel, channelId: outcome.channelId, seq: outcome.seq })
    } else {
      failed.push(outcome.failure)
    }
  }
  return { ok: failed.length === 0, applied, failed }
}

export function mergeSerializedEmbeds(existingJson: string | undefined, extraEmbed: unknown): string {
  if (!existingJson) return JSON.stringify([extraEmbed])
  const parsed: unknown = JSON.parse(existingJson)
  return JSON.stringify(Array.isArray(parsed) ? [...parsed, extraEmbed] : [extraEmbed])
}

export async function resolveBotLocalWakes(
  db: Database,
  botUserId: string,
  messageId: string,
  localMachineId?: string,
): Promise<AgentWakeCommand[] | undefined> {
  if (!localMachineId) return undefined
  try {
    const binding = await queries.communityBot.getBotBinding(db, botUserId)
    if (!binding || !binding.isActive || binding.machineId !== localMachineId) return undefined
    const wakes = await buildLocalMachineWakeCommands(db, messageId, localMachineId)
    return wakes.length > 0 ? wakes : undefined
  } catch (err) {
    log.warn("bot_local_wakes_failed", { messageId, err: String(err) })
    return undefined
  }
}
