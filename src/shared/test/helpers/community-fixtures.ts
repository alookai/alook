import type { Database } from "../../src/db"
import { user } from "../../src/db/schema"
import {
  communityCategory,
  communityChannel,
  communityChannelMember,
  communityMessage,
  communityReadState,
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
}
type MessageSeed = Partial<typeof communityMessage.$inferInsert> & {
  id: string
  channelId: string
  authorId: string
  seq: number
}
type ReadStateSeed = Partial<typeof communityReadState.$inferInsert> & {
  id: string
  userId: string
  channelId: string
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
  await db.insert(communityChannelMember).values(rows.map(row => ({
    relation: "access",
    addedAt: DEFAULT_TS,
    ...row,
  })))
}

export async function seedMessages(db: Database, rows: MessageSeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(communityMessage).values(rows.map(row => ({
    content: "",
    createdAt: DEFAULT_TS,
    ...row,
  })))
}

export async function seedReadStates(db: Database, rows: ReadStateSeed[]): Promise<void> {
  if (rows.length === 0) return
  await db.insert(communityReadState).values(rows.map(row => ({
    lastReadAt: DEFAULT_TS,
    lastReadSeq: 0,
    ...row,
  })))
}
