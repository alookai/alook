import { eq, and, gt, isNull } from "drizzle-orm";
import { session, user } from "../schema";
import type { Database } from "..";

export async function getValidSessionWithIdentity(
  db: Database,
  token: string
): Promise<{ userId: string; name: string; discriminator: string; sessionId: string; expiresAt: string } | null> {
  const rows = await db
    .select({
      userId: session.userId,
      name: user.name,
      discriminator: user.discriminator,
      sessionId: session.id,
      expiresAt: session.expiresAt,
    })
    .from(session)
    .innerJoin(user, eq(user.id, session.userId))
    .where(
      and(
        eq(session.token, token),
        isNull(user.deletedAt),
        eq(user.isBot, false),
        gt(session.expiresAt, new Date().toISOString())
      )
    );
  if (rows.length === 0) return null;
  return rows[0];
}

export async function getValidSessionByIdForUser(db: Database, id: string, userId: string) {
  const [row] = await db.select({ expiresAt: session.expiresAt }).from(session)
    .innerJoin(user, eq(user.id, session.userId))
    .where(and(eq(session.id, id), eq(session.userId, userId),
      gt(session.expiresAt, new Date().toISOString()), isNull(user.deletedAt), eq(user.isBot, false)))
    .limit(1);
  return row ?? null;
}

export async function getSessionWithUserByToken(
  db: Database,
  token: string,
): Promise<{
  sessionId: string;
  userId: string;
  email: string;
  expiresAt: string;
  isBot: boolean;
  deletedAt: string | null;
} | null> {
  const [row] = await db
    .select({
      sessionId: session.id,
      userId: session.userId,
      email: user.email,
      expiresAt: session.expiresAt,
      isBot: user.isBot,
      deletedAt: user.deletedAt,
    })
    .from(session)
    .innerJoin(user, eq(user.id, session.userId))
    .where(eq(session.token, token))
    .limit(1);
  return row ?? null;
}

export async function deleteSessionById(db: Database, sessionId: string): Promise<void> {
  await db.delete(session).where(eq(session.id, sessionId));
}
