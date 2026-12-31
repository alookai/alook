import {
  sqliteTable,
  text,
  integer,
  index,
  uniqueIndex,
  check,
  type AnySQLiteColumn,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import type { MobileHandoffDeviceHint } from "../lib/mobile-handoff-contract";
import type {
  QrSigninClientType,
  QrSigninDeviceHint,
  QrSigninScannerClientType,
  QrSigninStatus,
} from "../lib/cross-device-qr-auth-values";

// `ownerUserId` is a real, already-applied self-referencing FK — see
// `src/web/migrations/0050_community_bots.sql` (`ownerUserId TEXT REFERENCES
// user(id)`, no `ON DELETE` clause, so SQLite/D1 default to `NO ACTION`: the
// DB refuses to delete an owner while they still have bot rows pointing at
// them). `.references()` below is a type-level sync with that DDL, not a new
// constraint — do not generate a migration for it. Any future user-delete
// path should still call `assertNoLiveBots` (see `queries/community/bot.ts`)
// to fail early with a clear error before hitting the FK.
export const user = sqliteTable(
  "user",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    name: text("name").notNull().default(""),
    email: text("email").unique().notNull(),
    emailVerified: integer("emailVerified", { mode: "boolean" }),
    image: text("image"),
    avatarVersion: integer("avatarVersion").notNull().default(0),
    avatarObjectKey: text("avatarObjectKey"),
    createdAt: text("createdAt").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updatedAt").notNull().$defaultFn(() => new Date().toISOString()),
    isBot: integer("isBot", { mode: "boolean" }).notNull().default(false),
    ownerUserId: text("ownerUserId").references((): AnySQLiteColumn => user.id, { onDelete: "no action" }),
    deletedAt: text("deletedAt"),
    discriminator: text("discriminator").notNull().default("0000"),
    // For bots: ISO timestamp of the last "refresh context" (a `nap` or an
    // owner `session_reset` — both reset the agent's working context). Written
    // only at the nap/session_reset audit chokepoint, so it's a monotonic
    // historical fact that never drifts from the audit log. NULL = never
    // refreshed. Surfaced in the my-bots list as "last refreshed N ago".
    lastRefreshContextAt: text("lastRefreshContextAt"),
  },
  (t) => [
    index("idx_user_isBot_deletedAt_id_lookup").on(t.isBot, t.deletedAt, t.id),
    index("idx_user_pending_deletion").on(t.isBot, t.updatedAt, t.id).where(sql`${t.deletedAt} IS NOT NULL`),
    index("idx_user_ownerUserId_isBot").on(t.ownerUserId, t.isBot)]
);

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey().$defaultFn(() => nanoid()),
    userId: text("userId")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    token: text("token").unique().notNull(),
    expiresAt: text("expiresAt").notNull(),
    ipAddress: text("ipAddress"),
    userAgent: text("userAgent"),
    createdAt: text("createdAt").notNull().$defaultFn(() => new Date().toISOString()),
    updatedAt: text("updatedAt").notNull().$defaultFn(() => new Date().toISOString()),
  },
  (t) => [index("idx_session_token_expires").on(t.token, t.expiresAt)]
);

export const account = sqliteTable("account", {
  id: text("id").primaryKey().$defaultFn(() => nanoid()),
  userId: text("userId")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accountId: text("accountId").notNull(),
  providerId: text("providerId").notNull(),
  accessToken: text("accessToken"),
  refreshToken: text("refreshToken"),
  accessTokenExpiresAt: text("accessTokenExpiresAt"),
  refreshTokenExpiresAt: text("refreshTokenExpiresAt"),
  scope: text("scope"),
  idToken: text("idToken"),
  password: text("password"),
  createdAt: text("createdAt").notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updatedAt").notNull().$defaultFn(() => new Date().toISOString()),
}, (t) => [
    index("idx_account_providerId_accountId_lookup").on(t.providerId, t.accountId),
  ]);

export const verification = sqliteTable("verification", {
  id: text("id").primaryKey().$defaultFn(() => nanoid()),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: text("expiresAt").notNull(),
  createdAt: text("createdAt").notNull().$defaultFn(() => new Date().toISOString()),
  updatedAt: text("updatedAt").notNull().$defaultFn(() => new Date().toISOString()),
}, (t) => [
    index("idx_verification_identifier_lookup").on(t.identifier),
    index("idx_verification_value_lookup").on(t.value),
    index("idx_verification_expiresAt_lookup").on(t.expiresAt),
  ]);

export type { NativeOauthProvider, NativeOauthPlatform, NativeOauthFailureCode } from "../lib/native-oauth-contract";
import type { NativeOauthProvider, NativeOauthPlatform, NativeOauthFailureCode } from "../lib/native-oauth-contract";

export const NATIVE_OAUTH_STATUSES = [
  "pending",
  "opened",
  "ready",
  "exchanging",
  "consumed",
  "failed",
  "cancelled",
  "replaced",
] as const;
export type NativeOauthStatus = (typeof NATIVE_OAUTH_STATUSES)[number];

export const nativeOauthAttempt = sqliteTable(
  "native_oauth_attempt",
  {
    id: text("id").primaryKey(),
    instanceKeyHash: text("instance_key_hash").notNull(),
    stateHash: text("state_hash").notNull(),
    pkceChallenge: text("pkce_challenge").notNull(),
    provider: text("provider").$type<NativeOauthProvider>().notNull(),
    platform: text("platform").$type<NativeOauthPlatform>().notNull(),
    redirectPath: text("redirect_path").notNull(),
    status: text("status").$type<NativeOauthStatus>().notNull().default("pending"),
    handoffCodeHash: text("handoff_code_hash"),
    handoffExpiresAt: integer("handoff_expires_at"),
    authKind: text("auth_kind").$type<"signin" | "signup">(),
    failureCode: text("failure_code").$type<NativeOauthFailureCode>(),
    attemptExpiresAt: integer("attempt_expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    openedAt: integer("opened_at"),
    readyAt: integer("ready_at"),
    consumedAt: integer("consumed_at"),
    failedAt: integer("failed_at"),
    cancelledAt: integer("cancelled_at"),
    replacedAt: integer("replaced_at"),
  },
  (t) => [
    index("idx_native_oauth_attempt_attempt_expires_at_lookup").on(t.attemptExpiresAt),
    index("idx_native_oauth_attempt_instance_status").on(
      t.instanceKeyHash,
      t.status,
    ),
    index("idx_native_oauth_attempt_id_status_expiry").on(
      t.id,
      t.status,
      t.attemptExpiresAt,
    ),
    index("idx_native_oauth_attempt_terminal_cleanup").on(
      t.status,
      t.updatedAt,
    ),
    uniqueIndex("uq_native_oauth_attempt_instance_live")
      .on(t.instanceKeyHash)
      .where(sql`status IN ('pending', 'opened', 'ready', 'exchanging')`),
    uniqueIndex("uq_native_oauth_attempt_handoff_hash")
      .on(t.handoffCodeHash)
      .where(sql`handoff_code_hash IS NOT NULL`),
    check(
      "ck_native_oauth_attempt_id",
      sql`length(${t.id}) BETWEEN 22 AND 64 AND ${t.id} NOT GLOB '*[^A-Za-z0-9_-]*'`,
    ),
    check(
      "ck_native_oauth_attempt_hashes",
      sql`length(${t.instanceKeyHash}) = 64 AND ${t.instanceKeyHash} NOT GLOB '*[^0-9a-f]*'
        AND length(${t.stateHash}) = 64 AND ${t.stateHash} NOT GLOB '*[^0-9a-f]*'
        AND length(${t.pkceChallenge}) = 43 AND ${t.pkceChallenge} NOT GLOB '*[^A-Za-z0-9_-]*'
        AND (${t.handoffCodeHash} IS NULL OR (length(${t.handoffCodeHash}) = 64 AND ${t.handoffCodeHash} NOT GLOB '*[^0-9a-f]*'))`,
    ),
    check(
      "ck_native_oauth_attempt_enums",
      sql`${t.provider} IN ('github', 'google', 'apple')
        AND ${t.platform} IN ('macos', 'windows', 'linux', 'ios', 'android')
        AND ${t.status} IN ('pending', 'opened', 'ready', 'exchanging', 'consumed', 'failed', 'cancelled', 'replaced')
        AND (${t.authKind} IS NULL OR ${t.authKind} IN ('signin', 'signup'))
        AND (${t.failureCode} IS NULL OR ${t.failureCode} IN ('access_denied', 'provider_error', 'oauth_callback_failed', 'start_failed', 'invalid_handoff'))`,
    ),
    check(
      "ck_native_oauth_attempt_redirect",
      sql`length(${t.redirectPath}) BETWEEN 1 AND 2048
        AND substr(${t.redirectPath}, 1, 1) = '/'
        AND substr(${t.redirectPath}, 1, 2) <> '//'
        AND instr(${t.redirectPath}, char(92)) = 0`,
    ),
    check(
      "ck_native_oauth_attempt_epochs",
      sql`typeof(${t.createdAt}) = 'integer' AND ${t.createdAt} BETWEEN 0 AND 9007199254740991
        AND typeof(${t.updatedAt}) = 'integer' AND ${t.updatedAt} BETWEEN ${t.createdAt} AND 9007199254740991
        AND typeof(${t.attemptExpiresAt}) = 'integer' AND ${t.attemptExpiresAt} = ${t.createdAt} + 600000
        AND (${t.handoffExpiresAt} IS NULL OR (typeof(${t.handoffExpiresAt}) = 'integer' AND ${t.handoffExpiresAt} <= ${t.attemptExpiresAt}))`,
    ),
    check(
      "ck_native_oauth_attempt_state",
      sql`(
          ${t.status} = 'pending'
          AND ${t.openedAt} IS NULL AND ${t.readyAt} IS NULL AND ${t.consumedAt} IS NULL
          AND ${t.failedAt} IS NULL AND ${t.cancelledAt} IS NULL AND ${t.replacedAt} IS NULL
          AND ${t.handoffCodeHash} IS NULL AND ${t.handoffExpiresAt} IS NULL
          AND ${t.authKind} IS NULL AND ${t.failureCode} IS NULL
        ) OR (
          ${t.status} = 'opened'
          AND ${t.openedAt} IS NOT NULL AND ${t.readyAt} IS NULL AND ${t.consumedAt} IS NULL
          AND ${t.failedAt} IS NULL AND ${t.cancelledAt} IS NULL AND ${t.replacedAt} IS NULL
          AND ${t.handoffCodeHash} IS NULL AND ${t.handoffExpiresAt} IS NULL
          AND ${t.authKind} IS NULL AND ${t.failureCode} IS NULL
        ) OR (
          ${t.status} IN ('ready', 'exchanging')
          AND ${t.openedAt} IS NOT NULL AND ${t.readyAt} IS NOT NULL AND ${t.consumedAt} IS NULL
          AND ${t.failedAt} IS NULL AND ${t.cancelledAt} IS NULL AND ${t.replacedAt} IS NULL
          AND ${t.handoffCodeHash} IS NOT NULL AND ${t.handoffExpiresAt} IS NOT NULL
          AND ${t.handoffExpiresAt} = min(${t.readyAt} + 120000, ${t.attemptExpiresAt})
          AND ${t.authKind} IS NOT NULL AND ${t.failureCode} IS NULL
        ) OR (
          ${t.status} = 'consumed'
          AND ${t.openedAt} IS NOT NULL AND ${t.readyAt} IS NOT NULL AND ${t.consumedAt} IS NOT NULL
          AND ${t.failedAt} IS NULL AND ${t.cancelledAt} IS NULL AND ${t.replacedAt} IS NULL
          AND ${t.handoffCodeHash} IS NOT NULL AND ${t.handoffExpiresAt} IS NOT NULL
          AND ${t.authKind} IS NOT NULL AND ${t.failureCode} IS NULL
        ) OR (
          ${t.status} = 'failed'
          AND ${t.consumedAt} IS NULL AND ${t.failedAt} IS NOT NULL
          AND ${t.cancelledAt} IS NULL AND ${t.replacedAt} IS NULL
          AND ${t.failureCode} IS NOT NULL
        ) OR (
          ${t.status} = 'cancelled'
          AND ${t.consumedAt} IS NULL AND ${t.cancelledAt} IS NOT NULL
          AND ${t.failedAt} IS NULL AND ${t.replacedAt} IS NULL
          AND ${t.failureCode} IS NULL
        ) OR (
          ${t.status} = 'replaced'
          AND ${t.consumedAt} IS NULL AND ${t.replacedAt} IS NOT NULL
          AND ${t.failedAt} IS NULL AND ${t.cancelledAt} IS NULL
          AND ${t.failureCode} IS NULL
        )`,
    ),
  ],
);

export const MOBILE_HANDOFF_STATUSES = [
  "pending",
  "scanned",
  "approved",
  "exchanging",
  "consumed",
  "rejected",
  "cancelled",
  "replaced",
  "failed",
] as const;
export type MobileHandoffStatus = (typeof MOBILE_HANDOFF_STATUSES)[number];

export const mobileSigninHandoff = sqliteTable(
  "mobile_signin_handoff",
  {
    id: text("id").primaryKey(),
    userId: text("user_id").notNull(),
    qrTokenHash: text("qr_token_hash").notNull(),
    codeHash: text("code_hash").notNull(),
    status: text("status").$type<MobileHandoffStatus>().notNull().default("pending"),
    claimChallenge: text("claim_challenge"),
    deviceHint: text("device_hint").$type<MobileHandoffDeviceHint>(),
    ottCiphertext: text("ott_ciphertext"),
    ottHash: text("ott_hash"),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    expiresAt: integer("expires_at").notNull(),
    confirmExpiresAt: integer("confirm_expires_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    scannedAt: integer("scanned_at"),
    approvedAt: integer("approved_at"),
    consumedAt: integer("consumed_at"),
    rejectedAt: integer("rejected_at"),
    cancelledAt: integer("cancelled_at"),
    replacedAt: integer("replaced_at"),
    failedAt: integer("failed_at"),
  },
  (t) => [
    uniqueIndex("uq_mobile_signin_handoff_qr_hash").on(t.qrTokenHash),
    uniqueIndex("uq_mobile_signin_handoff_active_code")
      .on(t.codeHash)
      .where(sql`status = 'pending'`),
    uniqueIndex("uq_mobile_signin_handoff_user_live")
      .on(t.userId)
      .where(sql`status IN ('pending', 'scanned', 'approved', 'exchanging')`),
    index("idx_mobile_signin_handoff_user_status").on(t.userId, t.status),
    index("idx_mobile_signin_handoff_expires_at").on(t.expiresAt),
    index("idx_mobile_signin_handoff_terminal_cleanup").on(t.status, t.updatedAt),
    check(
      "ck_mobile_signin_handoff_id",
      sql`length(${t.id}) BETWEEN 22 AND 64 AND ${t.id} NOT GLOB '*[^A-Za-z0-9_-]*'`,
    ),
    check("ck_mobile_signin_handoff_user", sql`length(${t.userId}) BETWEEN 1 AND 128`),
    check(
      "ck_mobile_signin_handoff_hashes",
      sql`length(${t.qrTokenHash}) = 64 AND ${t.qrTokenHash} NOT GLOB '*[^0-9a-f]*'
        AND length(${t.codeHash}) = 64 AND ${t.codeHash} NOT GLOB '*[^0-9a-f]*'
        AND (${t.claimChallenge} IS NULL OR (
          length(${t.claimChallenge}) = 43
          AND ${t.claimChallenge} NOT GLOB '*[^A-Za-z0-9_-]*'
        ))
        AND (${t.deviceHint} IS NULL OR length(${t.deviceHint}) BETWEEN 1 AND 64)
        AND (${t.ottCiphertext} IS NULL OR length(${t.ottCiphertext}) BETWEEN 32 AND 512)
        AND (${t.ottHash} IS NULL OR (
          length(${t.ottHash}) = 64 AND ${t.ottHash} NOT GLOB '*[^0-9a-f]*'
        ))`,
    ),
    check(
      "ck_mobile_signin_handoff_status",
      sql`${t.status} IN (
          'pending', 'scanned', 'approved', 'exchanging',
          'consumed', 'rejected', 'cancelled', 'replaced', 'failed'
        )
        AND typeof(${t.failedAttempts}) = 'integer' AND ${t.failedAttempts} BETWEEN 0 AND 5`,
    ),
    check(
      "ck_mobile_signin_handoff_epochs",
      sql`typeof(${t.createdAt}) = 'integer' AND ${t.createdAt} BETWEEN 0 AND 9007199254740991
        AND typeof(${t.updatedAt}) = 'integer'
        AND ${t.updatedAt} BETWEEN ${t.createdAt} AND 9007199254740991
        AND typeof(${t.expiresAt}) = 'integer' AND ${t.expiresAt} = ${t.createdAt} + 60000
        AND (${t.confirmExpiresAt} IS NULL OR (
          typeof(${t.confirmExpiresAt}) = 'integer'
          AND ${t.scannedAt} IS NOT NULL
          AND ${t.confirmExpiresAt} = max(${t.expiresAt}, ${t.scannedAt} + 30000)
          AND ${t.confirmExpiresAt} <= ${t.createdAt} + 90000
        ))`,
    ),
  ],
);

export const qrSigninSession = sqliteTable(
  "qr_signin_session",
  {
    id: text("id").primaryKey(),
    qrTokenHash: text("qr_token_hash").notNull(),
    pkceChallenge: text("pkce_challenge").notNull(),
    status: text("status").$type<QrSigninStatus>().notNull().default("pending"),
    clientType: text("client_type").$type<QrSigninClientType>().notNull(),
    deviceHint: text("device_hint").$type<QrSigninDeviceHint>().notNull(),
    locationHint: text("location_hint"),
    requesterCountry: text("requester_country"),
    requesterCityHash: text("requester_city_hash"),
    requesterAsnHash: text("requester_asn_hash"),
    challengeCode: text("challenge_code").notNull(),
    requireNumberMatch: integer("require_number_match").notNull().default(0),
    redirectPath: text("redirect_path").notNull().default("/c/me"),
    userId: text("user_id"),
    scannerClientType: text("scanner_client_type").$type<QrSigninScannerClientType>(),
    ottCiphertext: text("ott_ciphertext"),
    ottHash: text("ott_hash"),
    failedAttempts: integer("failed_attempts").notNull().default(0),
    expiresAt: integer("expires_at").notNull(),
    confirmExpiresAt: integer("confirm_expires_at"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    scannedAt: integer("scanned_at"),
    approvedAt: integer("approved_at"),
    consumedAt: integer("consumed_at"),
    rejectedAt: integer("rejected_at"),
    cancelledAt: integer("cancelled_at"),
    failedAt: integer("failed_at"),
    timeoutReportedAt: integer("timeout_reported_at"),
  },
  (t) => [
    uniqueIndex("uq_qr_signin_session_qr_hash").on(t.qrTokenHash),
    index("idx_qr_signin_session_user_status")
      .on(t.userId, t.status)
      .where(sql`user_id IS NOT NULL`),
    index("idx_qr_signin_session_expires_at").on(t.expiresAt),
    index("idx_qr_signin_session_terminal_cleanup").on(t.status, t.updatedAt),
    check(
      "ck_qr_signin_session_id",
      sql`length(${t.id}) BETWEEN 22 AND 64 AND ${t.id} NOT GLOB '*[^A-Za-z0-9_-]*'`,
    ),
    check(
      "ck_qr_signin_session_hashes",
      sql`length(${t.qrTokenHash}) = 64 AND ${t.qrTokenHash} NOT GLOB '*[^0-9a-f]*'
        AND length(${t.pkceChallenge}) = 43 AND ${t.pkceChallenge} NOT GLOB '*[^A-Za-z0-9_-]*'
        AND ${t.clientType} IN ('desktop', 'web')
        AND length(${t.deviceHint}) BETWEEN 1 AND 64
        AND (${t.locationHint} IS NULL OR length(${t.locationHint}) BETWEEN 1 AND 64)
        AND (${t.requesterCountry} IS NULL OR (
          length(${t.requesterCountry}) = 2 AND ${t.requesterCountry} NOT GLOB '*[^A-Z]*'
        ))
        AND (${t.requesterCityHash} IS NULL OR (
          length(${t.requesterCityHash}) = 64 AND ${t.requesterCityHash} NOT GLOB '*[^0-9a-f]*'
        ))
        AND (${t.requesterAsnHash} IS NULL OR (
          length(${t.requesterAsnHash}) = 64 AND ${t.requesterAsnHash} NOT GLOB '*[^0-9a-f]*'
        ))
        AND length(${t.challengeCode}) = 2 AND ${t.challengeCode} NOT GLOB '*[^0-9]*'
        AND typeof(${t.requireNumberMatch}) = 'integer' AND ${t.requireNumberMatch} IN (0, 1)
        AND length(${t.redirectPath}) BETWEEN 1 AND 512 AND ${t.redirectPath} LIKE '/%'
        AND (${t.userId} IS NULL OR length(${t.userId}) BETWEEN 1 AND 128)
        AND (${t.scannerClientType} IS NULL OR ${t.scannerClientType} IN ('mobile_app', 'mobile_web'))
        AND (${t.ottCiphertext} IS NULL OR length(${t.ottCiphertext}) BETWEEN 32 AND 512)
        AND (${t.ottHash} IS NULL OR (
          length(${t.ottHash}) = 64 AND ${t.ottHash} NOT GLOB '*[^0-9a-f]*'
        ))`,
    ),
    check(
      "ck_qr_signin_session_status",
      sql`${t.status} IN (
          'pending', 'scanned', 'approved', 'exchanging',
          'consumed', 'rejected', 'cancelled', 'failed'
        )
        AND typeof(${t.failedAttempts}) = 'integer' AND ${t.failedAttempts} BETWEEN 0 AND 5`,
    ),
    check(
      "ck_qr_signin_session_epochs",
      sql`typeof(${t.createdAt}) = 'integer' AND ${t.createdAt} BETWEEN 0 AND 9007199254740991
        AND typeof(${t.updatedAt}) = 'integer'
        AND ${t.updatedAt} BETWEEN ${t.createdAt} AND 9007199254740991
        AND typeof(${t.expiresAt}) = 'integer' AND ${t.expiresAt} = ${t.createdAt} + 90000
        AND (${t.confirmExpiresAt} IS NULL OR (
          typeof(${t.confirmExpiresAt}) = 'integer'
          AND ${t.scannedAt} IS NOT NULL
          AND ${t.confirmExpiresAt} = max(${t.expiresAt}, ${t.scannedAt} + 30000)
          AND ${t.confirmExpiresAt} <= ${t.createdAt} + 120000
        ))`,
    ),
    check(
      "ck_qr_signin_session_state",
      sql`(
        ${t.status} = 'pending'
        AND ${t.userId} IS NULL AND ${t.scannerClientType} IS NULL
        AND ${t.requireNumberMatch} = 0
        AND ${t.ottCiphertext} IS NULL AND ${t.ottHash} IS NULL
        AND ${t.confirmExpiresAt} IS NULL AND ${t.scannedAt} IS NULL AND ${t.approvedAt} IS NULL
        AND ${t.consumedAt} IS NULL AND ${t.rejectedAt} IS NULL AND ${t.cancelledAt} IS NULL
        AND ${t.failedAt} IS NULL
      ) OR (
        ${t.status} = 'scanned'
        AND ${t.userId} IS NOT NULL AND ${t.scannerClientType} IS NOT NULL
        AND ${t.ottCiphertext} IS NULL AND ${t.ottHash} IS NULL
        AND ${t.confirmExpiresAt} IS NOT NULL AND ${t.scannedAt} IS NOT NULL
        AND ${t.approvedAt} IS NULL AND ${t.consumedAt} IS NULL AND ${t.rejectedAt} IS NULL
        AND ${t.cancelledAt} IS NULL AND ${t.failedAt} IS NULL
      ) OR (
        ${t.status} IN ('approved', 'exchanging')
        AND ${t.userId} IS NOT NULL AND ${t.scannerClientType} IS NOT NULL
        AND ${t.ottCiphertext} IS NOT NULL AND ${t.ottHash} IS NOT NULL
        AND ${t.confirmExpiresAt} IS NOT NULL AND ${t.scannedAt} IS NOT NULL
        AND ${t.approvedAt} IS NOT NULL AND ${t.consumedAt} IS NULL AND ${t.rejectedAt} IS NULL
        AND ${t.cancelledAt} IS NULL AND ${t.failedAt} IS NULL
      ) OR (
        ${t.status} = 'consumed'
        AND ${t.userId} IS NOT NULL AND ${t.scannerClientType} IS NOT NULL
        AND ${t.ottCiphertext} IS NULL AND ${t.ottHash} IS NOT NULL
        AND ${t.confirmExpiresAt} IS NOT NULL AND ${t.scannedAt} IS NOT NULL
        AND ${t.approvedAt} IS NOT NULL AND ${t.consumedAt} IS NOT NULL AND ${t.rejectedAt} IS NULL
        AND ${t.cancelledAt} IS NULL AND ${t.failedAt} IS NULL
      ) OR (
        ${t.status} IN ('rejected', 'cancelled', 'failed')
        AND ${t.ottCiphertext} IS NULL AND ${t.consumedAt} IS NULL
        AND (${t.status} <> 'rejected' OR ${t.rejectedAt} IS NOT NULL)
        AND (${t.status} <> 'cancelled' OR ${t.cancelledAt} IS NOT NULL)
        AND (${t.status} <> 'failed' OR ${t.failedAt} IS NOT NULL)
      )`,
    ),
  ],
);
