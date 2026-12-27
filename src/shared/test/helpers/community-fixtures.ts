import { sql } from "drizzle-orm"
import type { Database } from "../../src/db"
import { user } from "../../src/db/schema"
import {
  buildDecisionCardEmbed,
  DecisionCardInputSchema,
  type DecisionCardAssignee,
} from "../../src/community/decision-card"
import {
  accountChannelCursor,
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityServer,
  communityServerMember,
} from "../../src/db/community-schema"

const DEFAULT_TS = "2026-01-01T00:00:00Z"

type UserSeed = Partial<typeof user.$inferInsert> & { id: string }
type ServerSeed = Partial<typeof communityServer.$inferInsert> & { id: string }
type ServerMemberSeed = Partial<typeof communityServerMember.$inferInsert> & {
  id: string
  serverId: string
  userId: string
}
type CategorySeed = Partial<typeof communityCategory.$inferInsert> & { id: string; serverId: string }
type ChannelSeed = Partial<typeof communityChannel.$inferInsert> & { id: string }
type ChannelMemberSeed = Partial<typeof communityChannelMember.$inferInsert> & {
  id: string
  channelId: string
  userId: string
  hasUnread?: number
}
type MessageSeed = Partial<typeof communityMessage.$inferInsert> & {
  id: string
  channelId: string
  authorId: string
  seq: number
}
type ReadStateSeed = {
  id?: string
  userId: string
  channelId: string
  lastReadAt?: string | null
  lastReadMessageId?: string | null
  lastReadSeq?: number
  revision?: number
}

export async function seedUsers(db: Database, rows: UserSeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(user).values(rows.map((row, index) => ({
    name: row.id,
    email: `${row.id}@test.local`,
    discriminator: String(index + 1).padStart(4, "0"),
    ...row,
  })))
}

export async function seedServers(db: Database, rows: ServerSeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(communityServer).values(rows.map((row, index) => ({
    name: row.id,
    discriminator: String(index + 1).padStart(4, "0"),
    ownerId: "owner",
    createdAt: DEFAULT_TS,
    ...row,
  })))
}

export async function seedServerMembers(db: Database, rows: ServerMemberSeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(communityServerMember).values(rows.map(row => ({
    role: "member",
    joinedAt: DEFAULT_TS,
    ...row,
  })))
}

export async function seedCategories(db: Database, rows: CategorySeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(communityCategory).values(rows.map(row => ({
    name: row.id,
    position: 0,
    private: 0,
    ...row,
  })))
}

export async function seedChannels(db: Database, rows: ChannelSeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(communityChannel).values(rows.map(row => ({
    type: "text",
    archived: 0,
    createdAt: DEFAULT_TS,
    ...row,
  })))
}

export async function seedChannelMembers(db: Database, rows: ChannelMemberSeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(communityChannelMember).values(rows.map(({ hasUnread: _hasUnread, ...row }) => ({
    relation: "access",
    addedAt: DEFAULT_TS,
    ...row,
  })))
  const notifyRows = rows.filter(row => row.relation === "notify")
  if (notifyRows.length > 0) {
    await db.insert(accountChannelCursor).values(notifyRows.map(row => ({
      accountId: row.userId,
      channelId: row.channelId,
      participating: 1,
      floorSeq: 0,
      readSeq: 0,
      hasUnread: row.hasUnread ?? 1,
      updatedRev: 0,
    }))).onConflictDoUpdate({
      target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
      set: {
        participating: 1,
        floorSeq: 0,
        hasUnread: sql`MAX(${accountChannelCursor.hasUnread}, excluded.has_unread)`,
      },
    })
  }
}

export async function seedMessages(db: Database, rows: MessageSeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(communityMessage).values(rows.map(row => ({
    content: "",
    createdAt: DEFAULT_TS,
    ...row,
  })))
  const maxByChannel = new Map<string, { seq: number; visSeq: number; at: string | null }>()
  for (const row of rows) {
    const prev = maxByChannel.get(row.channelId) ?? { seq: 0, visSeq: 0, at: null }
    const isVis = !row.deletedAt && (row.type ?? "default") !== "system"
    const at = row.createdAt ?? DEFAULT_TS
    maxByChannel.set(row.channelId, {
      seq: Math.max(prev.seq, row.seq),
      visSeq: isVis ? Math.max(prev.visSeq, row.seq) : prev.visSeq,
      at: isVis && (!prev.at || at > prev.at) ? at : prev.at,
    })
  }
  for (const [channelId, head] of maxByChannel) {
    await db.update(communityChannel).set({
      lastSeq: sql`MAX(${communityChannel.lastSeq}, ${head.seq})`,
      lastVisibleSeq: sql`MAX(${communityChannel.lastVisibleSeq}, ${head.visSeq})`,
      ...(head.at ? { lastMessageAt: sql`COALESCE(MAX(${communityChannel.lastMessageAt}, ${head.at}), ${head.at})` } : {}),
    }).where(sql`${communityChannel.id} = ${channelId}`)
  }
}

export async function seedReadStates(db: Database, rows: ReadStateSeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(accountChannelCursor).values(rows.map(row => ({
    accountId: row.userId,
    channelId: row.channelId,
    participating: 0,
    floorSeq: 0,
    readSeq: row.lastReadSeq ?? 0,
    readMessageId: row.lastReadMessageId ?? `seed-read-${row.userId}-${row.channelId}`,
    readAt: row.lastReadAt ?? DEFAULT_TS,
    hasUnread: 0,
    updatedRev: row.revision ?? 0,
  }))).onConflictDoUpdate({
    target: [accountChannelCursor.accountId, accountChannelCursor.channelId],
    set: {
      readSeq: sql`excluded.read_seq`,
      readMessageId: sql`excluded.read_message_id`,
      readAt: sql`excluded.read_at`,
      hasUnread: 0,
      updatedRev: sql`excluded.updated_rev`,
    },
  })
}

export function makeCardEmbeds(assignees: DecisionCardAssignee[], summary = "Approve rollout"): string {
  const embed = buildDecisionCardEmbed(
    DecisionCardInputSchema.parse({
      summary,
      questions: [
        {
          id: "q1",
          question: "Proceed with release?",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      ],
    }),
    assignees,
  )
  return JSON.stringify([embed])
}
