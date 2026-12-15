import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { nanoid } from "nanoid";
import type { Database } from "../..";
import { runBatchDynamic } from "../../batch";
import { jsonTextSet } from "../json-set";
import {
  communityAttachment,
  communityChannel,
  communityChannelMember,
  communityMention,
  communityMessage,
  communityMessageAttachment,
  communityNotificationSetting,
} from "../../community-schema";
import { communityBotBinding } from "../../community-machine-schema";
import { user } from "../../schema";
import { workThreadMeta } from "../../work-threads-schema";
import { extractMentionedUserIds } from "../../../lib/community-mentions";
import { formatHandle } from "../../../lib/discriminator";
import { MENTION_KIND } from "../../../constants/community";
import { WORK_TURN_NONCE_PREFIX, hasWorkTurnEmbed } from "../../../community/work-threads";

export const MAX_CONSECUTIVE_BOT_WORK_TURNS = 3;

export interface ActiveOwnerBotIdentity {
  id: string;
  userId: string;
  name: string;
  discriminator: string;
}

const activeBotBindingJoin = and(
  eq(communityBotBinding.userId, user.id),
  eq(communityBotBinding.isActive, true),
);

export async function getWorkThreadAttachmentById(
  db: Database,
  channelId: string,
  attachmentId: string,
) {
  const rows = await db
    .select({ attachment: communityAttachment })
    .from(communityAttachment)
    .innerJoin(communityMessageAttachment, eq(communityMessageAttachment.attachmentId, communityAttachment.id))
    .innerJoin(communityMessage, eq(communityMessage.id, communityMessageAttachment.messageId))
    .where(and(
      eq(communityAttachment.id, attachmentId),
      eq(communityMessage.channelId, channelId),
      isNull(communityMessage.deletedAt),
    ))
    .limit(1);
  return rows[0]?.attachment ?? null;
}

export async function listActiveOwnerBotsForWorkThread(
  db: Database,
  ownerUserId: string,
): Promise<ActiveOwnerBotIdentity[]> {
  const rows = await db
    .select({ id: user.id, name: user.name, discriminator: user.discriminator })
    .from(user)
    .innerJoin(communityBotBinding, activeBotBindingJoin)
    .where(and(eq(user.ownerUserId, ownerUserId), eq(user.isBot, true)));
  return rows.map((row) => ({ id: row.id, userId: row.id, name: row.name, discriminator: row.discriminator }));
}

export async function isActiveOwnerBot(
  db: Database,
  botUserId: string,
  ownerUserId: string,
): Promise<boolean> {
  const rows = await db
    .select({ id: user.id })
    .from(user)
    .innerJoin(communityBotBinding, activeBotBindingJoin)
    .where(and(eq(user.id, botUserId), eq(user.ownerUserId, ownerUserId), eq(user.isBot, true)))
    .limit(1);
  return rows.length > 0;
}

export async function enrollAndExtractOwnerBotMentions(
  db: Database,
  input: {
    channelId: string;
    ownerUserId: string;
    content: string;
    messageId?: string;
    authorId?: string;
    ownerBots?: readonly ActiveOwnerBotIdentity[];
  },
): Promise<{
  mentionedBotUserIds: string[];
  ownerBots: ActiveOwnerBotIdentity[];
  ownerBotHandles: string[];
}> {
  const ownerBots = input.ownerBots
    ? [...input.ownerBots]
    : await listActiveOwnerBotsForWorkThread(db, input.ownerUserId);
  const ownerBotHandles = ownerBots.map((bot) => formatHandle(bot.name, bot.discriminator));
  if (ownerBots.length === 0 || !input.content.includes("@")) {
    return { mentionedBotUserIds: [], ownerBots, ownerBotHandles };
  }
  const mentionedBotUserIds = [...new Set(extractMentionedUserIds(input.content, ownerBots))]
    .filter((uid) => uid !== input.authorId);
  if (mentionedBotUserIds.length === 0) {
    return { mentionedBotUserIds: [], ownerBots, ownerBotHandles };
  }

  const statements: BatchItem<"sqlite">[] = [];
  for (const botUserId of mentionedBotUserIds) {
    statements.push(
      db.insert(communityChannelMember).values({
        id: nanoid(),
        channelId: input.channelId,
        userId: botUserId,
        relation: "access",
        source: "added",
        addedBy: input.ownerUserId,
        addedAt: "",
      }).onConflictDoNothing(),
      db.insert(communityNotificationSetting).values({
        id: nanoid(),
        userId: botUserId,
        serverId: null,
        channelId: input.channelId,
        level: "mentions",
      }).onConflictDoNothing(),
    );
    if (input.messageId) {
      statements.push(
        db.insert(communityMention).values({
          messageId: input.messageId,
          userId: botUserId,
          kind: MENTION_KIND.MENTION,
        }).onConflictDoNothing(),
      );
    }
  }
  if (statements.length > 0) await runBatchDynamic(db, statements);
  return { mentionedBotUserIds, ownerBots, ownerBotHandles };
}

export async function listWorkThreadAllNotifyBotIds(
  db: Database,
  channelId: string,
  ownerUserId: string,
): Promise<string[]> {
  const rows = await db
    .select({ userId: communityChannelMember.userId })
    .from(communityChannelMember)
    .innerJoin(
      communityNotificationSetting,
      and(
        eq(communityNotificationSetting.channelId, communityChannelMember.channelId),
        eq(communityNotificationSetting.userId, communityChannelMember.userId),
      ),
    )
    .innerJoin(
      user,
      and(
        eq(user.id, communityChannelMember.userId),
        eq(user.isBot, true),
        eq(user.ownerUserId, ownerUserId),
        isNull(user.deletedAt),
      ),
    )
    .innerJoin(communityBotBinding, activeBotBindingJoin)
    .where(and(
      eq(communityChannelMember.channelId, channelId),
      eq(communityChannelMember.relation, "access"),
      eq(communityNotificationSetting.level, "all"),
    ));
  return rows.map((r) => r.userId);
}

export async function listAccessibleWorkThreadsForUser(
  db: Database,
  userId: string,
): Promise<Array<{ channelId: string; title: string; updatedAt: string }>> {
  return db
    .select({
      channelId: communityChannel.id,
      title: communityChannel.name,
      updatedAt: workThreadMeta.updatedAt,
    })
    .from(communityChannelMember)
    .innerJoin(
      communityChannel,
      and(eq(communityChannel.id, communityChannelMember.channelId), eq(communityChannel.type, "work_thread")),
    )
    .innerJoin(workThreadMeta, eq(workThreadMeta.channelId, communityChannel.id))
    .where(and(
      eq(communityChannelMember.userId, userId),
      eq(communityChannelMember.relation, "access"),
      isNull(workThreadMeta.archivedAt),
    ))
    .orderBy(desc(workThreadMeta.updatedAt));
}

function isWorkTurnRow(row: { clientNonce: string | null; embeds: string | null }): boolean {
  if (row.clientNonce?.startsWith(WORK_TURN_NONCE_PREFIX)) return true;
  if (!row.embeds) return false;
  try {
    const parsed = JSON.parse(row.embeds) as unknown;
    return Array.isArray(parsed) && hasWorkTurnEmbed(parsed);
  } catch {
    return false;
  }
}

export async function countConsecutiveBotWorkTurnsSinceLastHuman(
  db: Database,
  channelId: string,
): Promise<number> {
  const rows = await db
    .select({
      clientNonce: communityMessage.clientNonce,
      embeds: communityMessage.embeds,
      authorIsBot: user.isBot,
    })
    .from(communityMessage)
    .leftJoin(user, eq(user.id, communityMessage.authorId))
    .where(and(eq(communityMessage.channelId, channelId), isNull(communityMessage.deletedAt)))
    .orderBy(desc(communityMessage.seq))
    .limit(20);

  let workTurns = 0;
  for (const row of rows) {
    if (isWorkTurnRow(row)) workTurns += 1;
    else if (!row.authorIsBot) break;
  }
  return workTurns;
}

export async function listExistingWorkThreadChannelIds(
  db: Database,
  machineId: string,
  channelIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(channelIds.filter(Boolean))];
  if (unique.length === 0) return new Set();
  const rows = await db
    .select({ channelId: workThreadMeta.channelId, machineId: workThreadMeta.machineId })
    .from(workThreadMeta)
    .where(inArray(workThreadMeta.channelId, jsonTextSet(db, unique)));
  return new Set(rows.filter((r) => r.machineId === machineId).map((r) => r.channelId));
}
