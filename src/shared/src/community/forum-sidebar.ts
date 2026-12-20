import { z } from "zod"
import { BUSINESS_SCHEMA_VERSION } from "../business-schema-version"
import { CommunityChannelResourceSchema, CommunityResourceBundleSchema } from "./resources"

export const FORUM_SIDEBAR_MAX_PER_PARENT = 5
export const FORUM_SIDEBAR_MAX_PINNED_PER_PARENT = 5
export const FORUM_SIDEBAR_ACTIVITY_HOURS = 72
export const FORUM_SIDEBAR_ACTIVITY_WINDOW_MS = FORUM_SIDEBAR_ACTIVITY_HOURS * 60 * 60 * 1000
export const FORUM_SIDEBAR_ACTIVE_WITHIN = `${FORUM_SIDEBAR_ACTIVITY_HOURS}h`

const timestamp = z.string().refine(value => Number.isFinite(Date.parse(value)))
export const CommunityForumSidebarChannelSummarySchema = CommunityChannelResourceSchema.pick({
  id: true, name: true, serverId: true, parentChannelId: true, parentMessageId: true,
}).extend({
  serverId: CommunityChannelResourceSchema.shape.serverId.unwrap(),
  parentChannelId: CommunityChannelResourceSchema.shape.parentChannelId.unwrap(),
  parentMessageId: CommunityChannelResourceSchema.shape.parentMessageId.unwrap(),
  activityAt: timestamp, expiresAt: timestamp, unread: z.boolean(),
  pinnedAt: timestamp.nullable().optional(),
})

export const CommunityForumSidebarEnvelopeSchema = z.strictObject({
  schemaVersion: z.literal(BUSINESS_SCHEMA_VERSION), serverId: z.string().min(1),
  channels: z.array(CommunityForumSidebarChannelSummarySchema),
  canonicalChannels: z.array(CommunityForumSidebarChannelSummarySchema),
  retainedChannel: CommunityForumSidebarChannelSummarySchema.nullable(),
  retainedDisposition: z.enum(["eligible", "opener-archived", "genuine-negative"]).nullable(),
  resources: CommunityResourceBundleSchema,
  serverNow: timestamp,
}).superRefine((data, ctx) => {
  const fail = () => ctx.addIssue({ code: "custom", message: "Forum sidebar resource closure mismatch" })
  const selected = [...data.canonicalChannels, ...(data.retainedChannel ? [data.retainedChannel] : [])]
  const selectedIds = new Set(selected.map(row => row.id))
  if (data.resources.servers.some(row => row.id !== data.serverId)
    || data.resources.channels.some(row => row.serverId !== data.serverId)
    || new Set(data.channels.map(row => row.id)).size !== data.channels.length
    || new Set(data.canonicalChannels.map(row => row.id)).size !== data.canonicalChannels.length
    || data.channels.some(row => !selectedIds.has(row.id))
    || (data.retainedDisposition === "eligible") !== (data.retainedChannel !== null)) {
    return fail()
  }

  const pinnedByParent = new Map<string, number>()
  const unpinnedByParent = new Map<string, number>()
  for (const row of data.canonicalChannels) {
    const counts = row.pinnedAt ? pinnedByParent : unpinnedByParent
    const next = (counts.get(row.parentChannelId) ?? 0) + 1
    if (next > (row.pinnedAt ? FORUM_SIDEBAR_MAX_PINNED_PER_PARENT : FORUM_SIDEBAR_MAX_PER_PARENT)) return fail()
    counts.set(row.parentChannelId, next)
  }

  const threadChannels = new Map(data.resources.channels.filter(c => c.type === "thread").map(c => [c.id, c]))
  const messageChannels = new Map(data.resources.messages.map(m => [m.id, m.channelId]))
  const viewerNotifyChannels = new Set(
    data.resources.memberships
      .filter(m => m.userId === data.resources.viewerId && m.relation === "notify")
      .map(m => m.channelId),
  )

  for (const row of selected) {
    const channel = threadChannels.get(row.id)
    if (!channel
      || channel.serverId !== row.serverId
      || channel.parentChannelId !== row.parentChannelId
      || channel.parentMessageId !== row.parentMessageId
      || messageChannels.get(row.parentMessageId) !== row.parentChannelId
      || (!row.pinnedAt && !viewerNotifyChannels.has(row.id))) {
      return fail()
    }
  }
})

export type CommunityForumSidebarEnvelope = z.infer<typeof CommunityForumSidebarEnvelopeSchema>
