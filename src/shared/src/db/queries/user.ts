import { eq, inArray, sql, and, ne, isNull } from "drizzle-orm";
import { nanoid } from "nanoid";
import { account, user } from "../schema";
import type { Database } from "..";
import { escapeLikePattern } from "../../lib/sql-like";
import { computeDiscriminator } from "../../lib/discriminator";
import { isUniqueConstraintError } from "../../lib/db-errors";
import { maxInParams, queryInChunks } from "./chunk";
import { dedupAsciiHandles, jsonHandleTargets } from "./json-set";

const MAX_DISCRIMINATOR_ATTEMPTS = 5;

const MIN_DISCRIMINATOR_WIDTH = 4;
/**
 * Absurd-width deadloop catcher. A width this large means 10^18 same-name
 * entities, which is physically impossible — so reaching it is a bug, not real
 * contention. We throw LOUDLY there (never a silent cap): "never-cap" means no
 * ceiling under REAL contention, and 4→5 digits alone already needs 10^4
 * same-name rows. Also keeps 10**width inside JS safe-integer range.
 */
const MAX_DISCRIMINATOR_WIDTH = 18;

// ─── Column projections ──────────────────────────────────────────────────────
//
// `queries.user.*` used to `.select()` every column, which silently leaked new
// columns (isBot / ownerUserId / deletedAt) into every downstream consumer,
// including Better-Auth's session payload. To fix that safely-by-default:
//
//   - getUser*     — return `PublicUser`  (no internal columns).
//   - getUserInternal — return `PublicUser & InternalUserFields`, for ownership
//                       scoping, session guards, and other trusted paths only.
//
// New columns default to `InternalUserFields`. Adding a public one requires an
// explicit change to the `publicUserColumns` projection below.

const publicUserColumns = {
  id: user.id,
  name: user.name,
  email: user.email,
  emailVerified: user.emailVerified,
  image: user.image,
  avatarVersion: user.avatarVersion,
  createdAt: user.createdAt,
  updatedAt: user.updatedAt,
  discriminator: user.discriminator,
} as const;

const internalUserColumns = {
  ...publicUserColumns,
  isBot: user.isBot,
  ownerUserId: user.ownerUserId,
  deletedAt: user.deletedAt,
} as const;

export type PublicUser = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean | null;
  image: string | null;
  avatarVersion: number;
  createdAt: string;
  updatedAt: string;
  discriminator: string;
};

export type InternalUserFields = {
  isBot: boolean;
  ownerUserId: string | null;
  deletedAt: string | null;
};

export type AvatarPublishState = {
  id: string;
  image: string | null;
  avatarVersion: number;
  avatarObjectKey: string | null;
};

const avatarPublishColumns = {
  id: user.id,
  image: user.image,
  avatarVersion: user.avatarVersion,
  avatarObjectKey: user.avatarObjectKey,
} as const;

export type LiveUserAvatarState = AvatarPublishState & {
  isBot: boolean;
  ownerUserId: string | null;
};

export async function getLiveUserAvatarState(
  db: Database,
  userId: string
): Promise<LiveUserAvatarState | null> {
  const rows = await db
    .select({
      ...avatarPublishColumns,
      isBot: user.isBot,
      ownerUserId: user.ownerUserId,
    })
    .from(user)
    .where(and(eq(user.id, userId), isNull(user.deletedAt)))
    .limit(1);
  return rows[0] ?? null;
}

export async function getLiveHumanAvatarState(
  db: Database,
  userId: string
): Promise<AvatarPublishState | null> {
  const rows = await db
    .select(avatarPublishColumns)
    .from(user)
    .where(
      and(
        eq(user.id, userId),
        eq(user.isBot, false),
        isNull(user.deletedAt)
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

export async function publishHumanAvatar(
  db: Database,
  userId: string,
  input: { objectKey: string; stableUrl: string }
): Promise<{ previous: AvatarPublishState; current: AvatarPublishState } | null> {
  const scope = and(
    eq(user.id, userId),
    eq(user.isBot, false),
    isNull(user.deletedAt)
  );
  const before = db.select(avatarPublishColumns).from(user).where(scope).limit(1);
  const publish = db
    .update(user)
    .set({
      image: input.stableUrl,
      avatarVersion: sql`${user.avatarVersion} + 1`,
      avatarObjectKey: input.objectKey,
      updatedAt: new Date().toISOString(),
    })
    .where(scope)
    .returning(avatarPublishColumns);
  const results = (await db.batch([before, publish] as any)) as any[];
  const previous = (Array.isArray(results[0]) ? results[0][0] : undefined) as
    | AvatarPublishState
    | undefined;
  const current = (Array.isArray(results[1]) ? results[1][0] : undefined) as
    | AvatarPublishState
    | undefined;
  return previous && current ? { previous, current } : null;
}

export type InternalUser = PublicUser & InternalUserFields;

// ─── Public vs. self lookups (as of 2026-07-09) ─────────────────────────────
//
// Every lookup below is one of exactly two kinds, and the function name is
// now the only contract — there is no boolean flag left for a caller to
// forget to pass:
//
//   - "Public" lookups (`getUserPublic`, `getUserByNameCaseInsensitive`,
//     `getUserByNameAndDiscriminator`, `searchUsersByName`) always exclude
//     soft-deleted rows. Used to resolve *someone else's* identity from a
//     public-facing surface (profile, block, search, friend-request-by-
//     username, DM-ref resolution) — a tombstoned account must never appear
//     live on any of these.
//   - "Self" lookups (`getUserSelf`, `getUsersByIds`, `getUserByEmailInternal`) never
//     filter `deletedAt`. Used for the caller's own row, or for hydrating
//     already-known ids/emails from an internal/identity/history context
//     (own profile, own post/DM creation, Better-Auth adapter, email
//     dispatch, calendar, task payload building, tombstone rendering in
//     channel history) — none of these are "is this account still live"
//     checks, so there is nothing to filter.
//
// This previously lived behind a shared `excludeDeleted?: boolean` option
// with a `false` default. Two real call sites (`users/[userId]/profile`,
// `users/[userId]/block`) silently relied on that default and rendered a
// soft-deleted account as if it were live; `users/search` had the same bug
// via `searchUsersByName`. Splitting into named functions with no option
// closes that hole structurally instead of asking every future caller to
// remember a flag.

export async function getUserPublic(
  db: Database,
  id: string
): Promise<PublicUser | null> {
  const rows = await db
    .select(publicUserColumns)
    .from(user)
    .where(and(eq(user.id, id), isNull(user.deletedAt)));
  return (rows[0] as PublicUser | undefined) ?? null;
}

export function buildGetUserSelfQuery(db: Database, id: string) {
  return db
    .select(publicUserColumns)
    .from(user)
    .where(eq(user.id, id))
    .limit(1);
}

export async function getUserSelf(
  db: Database,
  id: string
): Promise<PublicUser | null> {
  const rows = await buildGetUserSelfQuery(db, id);
  return (rows[0] as PublicUser | undefined) ?? null;
}

export async function getUserInternal(
  db: Database,
  id: string
): Promise<InternalUser | null> {
  const rows = await db
    .select(internalUserColumns)
    .from(user)
    .where(eq(user.id, id));
  return (rows[0] as InternalUser | undefined) ?? null;
}

export async function getUserByEmailInternal(
  db: Database,
  email: string
): Promise<InternalUser | null> {
  const rows = await db
    .select(internalUserColumns)
    .from(user)
    .where(eq(user.email, email))
    .limit(1);
  return (rows[0] as InternalUser | undefined) ?? null;
}

/** Self/internal — history + tombstone rendering (channel threads/posts creator hydration). */
export async function getUsersByIds(
  db: Database,
  ids: string[]
): Promise<PublicUser[]> {
  return queryInChunks(ids, maxInParams(0), (part) =>
    db.select(publicUserColumns).from(user).where(inArray(user.id, part))
  );
}

export async function getUsersByIdsInternal(
  db: Database,
  ids: string[]
): Promise<InternalUser[]> {
  return queryInChunks(ids, maxInParams(0), (part) =>
    db.select(internalUserColumns).from(user).where(inArray(user.id, part))
  ) as Promise<InternalUser[]>;
}

/**
 * Auth-internal lookup for a stable OAuth identity. Better Auth 1.7 keys
 * social accounts by `(providerId, accountId)`; callers must supply the
 * provider-verified immutable subject, never an email address.
 */
export async function getUserByProviderAccount(
  db: Database,
  providerId: string,
  accountId: string
): Promise<PublicUser | null> {
  const rows = await db
    .select(publicUserColumns)
    .from(account)
    .innerJoin(user, eq(account.userId, user.id))
    .where(
      and(
        eq(account.providerId, providerId),
        eq(account.accountId, accountId)
      )
    )
    .limit(2);
  if (rows.length > 1) {
    throw new Error("multiple users share one provider account identity");
  }
  return (rows[0] as PublicUser | undefined) ?? null;
}

/** Public — bare-name fallback path (e.g. friend-request-by-username with no `#tag`). */
export async function getUserByNameCaseInsensitive(
  db: Database,
  name: string
): Promise<PublicUser | null> {
  const rows = await db
    .select(publicUserColumns)
    .from(user)
    .where(and(sql`${user.name} COLLATE NOCASE = ${name}`, isNull(user.deletedAt)))
    .limit(1);
  return (rows[0] as PublicUser | undefined) ?? null;
}

/** Public — user picker / add-friend search surface. Always excludes deleted rows. */
export async function searchUsersByName(
  db: Database,
  name: string,
  opts?: {
    excludeUserId?: string;
    limit?: number;
    /** When set, filter to an exact name + discriminator match (`name#0042`). */
    discriminator?: string;
  }
): Promise<PublicUser[]> {
  const conditions: any[] = [isNull(user.deletedAt)];
  if (opts?.discriminator !== undefined) {
    // Exact match — used by the `name#0042` add-friend search path.
    conditions.push(eq(user.name, name));
    conditions.push(sql`${user.name} COLLATE NOCASE = ${name}`);
    conditions.push(eq(user.discriminator, opts.discriminator));
  } else {
    const pattern = `${escapeLikePattern(name)}%`;
    conditions.push(sql`${user.name} LIKE ${pattern} ESCAPE '\\'`);
  }
  if (opts?.excludeUserId) {
    conditions.push(ne(user.id, opts.excludeUserId));
  }
  return db
    .select(publicUserColumns)
    .from(user)
    .where(and(...conditions))
    .limit(opts?.limit ?? 20) as Promise<PublicUser[]>;
}

/**
 * Exact `name#0042` lookup — case-insensitive on `name` (matching
 * `getUserByNameCaseInsensitive`'s existing behavior so a caller switching
 * from bare-name to `name#tag` lookup doesn't regress case handling), exact
 * match on `discriminator`. Used by DM-ref resolution and mention/friend
 * disambiguation, where the pair must resolve to exactly one user. Public —
 * always excludes deleted rows.
 */
export async function getUserByNameAndDiscriminator(
  db: Database,
  name: string,
  discriminator: string
): Promise<PublicUser | null> {
  const rows = await db
    .select(publicUserColumns)
    .from(user)
    .where(
      and(
        sql`${user.name} COLLATE NOCASE = ${name}`,
        eq(user.discriminator, discriminator),
        isNull(user.deletedAt)
      )
    )
    .limit(1);
  return (rows[0] as PublicUser | undefined) ?? null;
}

export interface HandleLookupUser {
  id: string;
  name: string;
  discriminator: string;
  ownerUserId: string | null;
}

/**
 * Resolve up to 10 (name, discriminator) handles in a single D1 batch using
 * exact case-insensitive equality on `idx_user_name_discriminator`
 * (`user(name COLLATE NOCASE, discriminator) WHERE deletedAt IS NULL`).
 */
export async function getUsersByHandlesInternal(
  db: Database,
  handles: ReadonlyArray<{ name: string; discriminator: string }>,
): Promise<Array<HandleLookupUser | null>> {
  if (handles.length === 0) return [];
  const { uniqueHandles, indexToUniqueIdx } = dedupAsciiHandles(handles);
  if (uniqueHandles.length === 1) {
    const only = uniqueHandles[0]!;
    const rows = await db
      .select({
        id: user.id,
        name: user.name,
        discriminator: user.discriminator,
        ownerUserId: user.ownerUserId,
      })
      .from(user)
      .where(
        and(
          sql`${user.name} COLLATE NOCASE = ${only.name}`,
          eq(user.discriminator, only.discriminator),
          isNull(user.deletedAt),
        ),
      )
      .limit(1);
    const match = rows[0] ?? null;
    return handles.map(() => match);
  }
  const targets = jsonHandleTargets(uniqueHandles);
  const rows = await db
    .select({
      handleKey: targets.handleKey,
      id: user.id,
      name: user.name,
      discriminator: user.discriminator,
      ownerUserId: user.ownerUserId,
    })
    .from(targets.from)
    .crossJoin(user)
    .where(
      and(
        sql`${user.name} COLLATE NOCASE = ${targets.handleName}`,
        eq(user.discriminator, targets.handleDiscriminator),
        isNull(user.deletedAt),
      ),
    );
  const byUniqueIdx: Array<HandleLookupUser | null> = new Array(uniqueHandles.length).fill(null);
  for (const row of rows) {
    if (byUniqueIdx[row.handleKey] === null) {
      byUniqueIdx[row.handleKey] = {
        id: row.id,
        name: row.name,
        discriminator: row.discriminator,
        ownerUserId: row.ownerUserId,
      };
    }
  }
  return indexToUniqueIdx.map((idx) => byUniqueIdx[idx] ?? null);
}

/**
 * Wrap an insert that writes `computeDiscriminator(id)` so a collision against
 * the partial unique index (`idx_user_name_discriminator`, 0055 /
 * `idx_community_server_name_discriminator`, 0080) self-heals instead of
 * failing the caller's whole request. Calls `insertFn(discriminator)`; on
 * `isUniqueConstraintError` re-salts with `computeDiscriminator(id:width:attempt)`
 * and a FRESH `insertFn` call (the caller's closure re-reads the salted
 * discriminator each time — see `createUser`/`createBot`/`createServer`).
 *
 * NEVER caps: each width gets `MAX_DISCRIMINATOR_ATTEMPTS` salt tries, then the
 * discriminator WIDENS by one digit and keeps going. width=4/attempt=0 uses the
 * bare id (byte-identical to the pre-widening value, so existing rows never
 * rotate). Loud throughout — a non-unique error rethrows immediately, and the
 * final salted value is never handed back unchecked: the winning value is the
 * one whose `insertFn` actually committed. The only throw is the absurd-width
 * deadloop catcher (`MAX_DISCRIMINATOR_WIDTH`), which is loud, not a silent cap.
 */
export async function withUniqueDiscriminator<T>(
  _db: Database,
  input: { id: string; name: string },
  insertFn: (discriminator: string) => Promise<T>,
  collisionColumns?: readonly string[]
): Promise<T> {
  for (let width = MIN_DISCRIMINATOR_WIDTH; width <= MAX_DISCRIMINATOR_WIDTH; width++) {
    for (let attempt = 0; attempt < MAX_DISCRIMINATOR_ATTEMPTS; attempt++) {
      const discriminator =
        width === MIN_DISCRIMINATOR_WIDTH && attempt === 0
          ? computeDiscriminator(input.id)
          : computeDiscriminator(`${input.id}:${width}:${attempt}`, width);
      try {
        return await insertFn(discriminator);
      } catch (err) {
        if (!isUniqueConstraintError(err, collisionColumns)) throw err;
      }
    }
  }

  throw new Error(
    `discriminator allocation exceeded width ${MAX_DISCRIMINATOR_WIDTH} for name "${input.name}" — not a real collision`
  );
}

/**
 * Best-effort SELECT-based pre-check for callers that can't wrap their own
 * insert (Better Auth's `user.create.before` hook — the adapter inserts AFTER
 * the hook returns, so there's no insert call here to retry). Returns an
 * available discriminator, WIDENING the probe space exactly like
 * `withUniqueDiscriminator` widens its insert space: each width gets
 * `MAX_DISCRIMINATOR_ATTEMPTS` salt probes, then the discriminator widens by a
 * digit and keeps going — so email signup NEVER caps at 4 digits (the
 * insert-wrapped and probe exits both honour "never-cap"; only the mechanism
 * differs, since probe can't wrap its own insert).
 *
 * This is weaker than `withUniqueDiscriminator`: a concurrent signup of the
 * same name at the same instant can still race past the SELECT. The loud
 * backstop for probe is NOT here (this function never throws on collision) —
 * it is DOWNSTREAM at Better Auth's insert, which hits the partial unique index
 * and self-heals (the signup surfaces a generic error and the user's retry
 * mints a fresh id). Loud on collision, never a silent duplicate handle — just
 * with the loud terminal one hop downstream. The absurd-width catcher below is
 * the only throw here, matching `withUniqueDiscriminator`.
 */
export async function probeAvailableDiscriminator(
  db: Database,
  input: { id: string; name: string }
): Promise<string> {
  for (let width = MIN_DISCRIMINATOR_WIDTH; width <= MAX_DISCRIMINATOR_WIDTH; width++) {
    for (let attempt = 0; attempt < MAX_DISCRIMINATOR_ATTEMPTS; attempt++) {
      const discriminator =
        width === MIN_DISCRIMINATOR_WIDTH && attempt === 0
          ? computeDiscriminator(input.id)
          : computeDiscriminator(`${input.id}:${width}:${attempt}`, width);
      const existing = await getUserByNameAndDiscriminator(db, input.name, discriminator);
      if (!existing) return discriminator;
    }
  }

  throw new Error(
    `discriminator probe exceeded width ${MAX_DISCRIMINATOR_WIDTH} for name "${input.name}" — not a real collision`
  );
}

export async function createUser(
  db: Database,
  data: { name: string; email: string }
): Promise<PublicUser> {
  if (!data.name.trim()) throw new Error("user.name cannot be empty");

  const id = nanoid();
  return withUniqueDiscriminator(db, { id, name: data.name }, async (discriminator) => {
    const rows = await db
      .insert(user)
      .values({
        id,
        name: data.name,
        email: data.email,
        discriminator,
      })
      .returning(publicUserColumns);
    return rows[0] as PublicUser;
  });
}

/** omit a field to leave it unchanged; pass image: null to explicitly clear it. */
export async function updateUser(
  db: Database,
  id: string,
  data: { name?: string; image?: string | null }
): Promise<PublicUser | null> {
  if (data.name !== undefined && !data.name.trim()) {
    throw new Error("user.name cannot be empty");
  }
  const set: { name?: string; image?: string | null; updatedAt: string } = {
    updatedAt: new Date().toISOString(),
  };
  if (data.name !== undefined) set.name = data.name;
  if (data.image !== undefined) set.image = data.image;
  const rows = await db
    .update(user)
    .set(set)
    .where(eq(user.id, id))
    .returning(publicUserColumns);
  return (rows[0] as PublicUser | undefined) ?? null;
}
