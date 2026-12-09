import { createHmac } from 'node:crypto'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import {
  DEFAULT_LOADTEST_EMAIL_DOMAIN,
  DEFAULT_LOADTEST_EMAIL_PREFIX,
  assertAllowedLoadtestTarget,
  loadtestAccountEmail,
  loadtestAccountName,
} from './auth.mjs'

const execFileAsync = promisify(execFile)

export const EXPECTED_STAGING_D1_NAME = 'alook-app-staging'
export const STATIC_SESSION_EXPIRES_AT = '2036-01-01T00:00:00.000Z'
export const STATIC_D1_MAX_ROWS_PER_STATEMENT = 20

const REQUIRED_STATIC_FIELDS = [
  ['sessionSeed', 'LOADTEST_SESSION_SEED'],
  ['betterAuthSecret', 'STAGING_BETTER_AUTH_SECRET'],
]

export function resolveStaticSessionConfig(rawOptions = {}, env = process.env) {
  return {
    sessionSeed: rawOptions.sessionSeed ?? env.LOADTEST_SESSION_SEED ?? '',
    betterAuthSecret: rawOptions.stagingBetterAuthSecret ?? env.STAGING_BETTER_AUTH_SECRET ?? '',
  }
}

export function hasStaticSessionConfig(rawOptions = {}, env = process.env) {
  const cfg = resolveStaticSessionConfig(rawOptions, env)
  return REQUIRED_STATIC_FIELDS.every(([key]) => typeof cfg[key] === 'string' && cfg[key].trim().length > 0)
}

export function resolveAuthMode(rawOptions = {}, env = process.env) {
  const requested = rawOptions.authMode ?? env.LOADTEST_AUTH_MODE ?? 'auto'
  if (!['auto', 'static-session', 'email-password'].includes(requested)) {
    throw new Error(`Invalid authMode "${requested}"; expected auto, static-session, or email-password`)
  }
  if (requested === 'static-session') {
    const cfg = resolveStaticSessionConfig(rawOptions, env)
    const missing = REQUIRED_STATIC_FIELDS
      .filter(([key]) => typeof cfg[key] !== 'string' || !cfg[key].trim())
      .map(([, envName]) => envName)
    if (missing.length > 0) {
      throw new Error(`static-session mode requires environment variables: ${missing.join(', ')}`)
    }
    return 'static-session'
  }
  if (requested === 'email-password') return 'email-password'
  return hasStaticSessionConfig(rawOptions, env) ? 'static-session' : 'email-password'
}

export function loadtestStaticUserId(index) {
  return `lt_u_${String(index + 1).padStart(4, '0')}`
}

export function loadtestStaticSessionId(index) {
  return `lt_s_${String(index + 1).padStart(4, '0')}`
}

export function loadtestStaticDiscriminator(index) {
  return String(1000 + index).padStart(4, '0')
}

export function deriveStaticSessionToken(seed, index) {
  if (typeof seed !== 'string' || !seed) throw new Error('LOADTEST_SESSION_SEED is required')
  if (!Number.isInteger(index) || index < 0) throw new Error('Account index must be a non-negative integer')
  return createHmac('sha256', seed)
    .update(`alook-staging-loadtest-session:${index}`)
    .digest('hex')
}

export function signBetterAuthSessionCookie(token, secret, baseUrl) {
  if (typeof token !== 'string' || !token) throw new Error('Session token is required')
  if (typeof secret !== 'string' || !secret) throw new Error('STAGING_BETTER_AUTH_SECRET is required')
  const signature = createHmac('sha256', secret).update(token).digest('base64')
  const encoded = encodeURIComponent(`${token}.${signature}`)
  const cookieName = new URL(baseUrl).protocol === 'https:'
    ? '__Secure-better-auth.session_token'
    : 'better-auth.session_token'
  return `${cookieName}=${encoded}`
}

export function buildStaticSessionAccounts({
  baseUrl: baseUrlInput,
  users,
  sessionSeed,
  betterAuthSecret,
  emailPrefix = DEFAULT_LOADTEST_EMAIL_PREFIX,
  emailDomain = DEFAULT_LOADTEST_EMAIL_DOMAIN,
}) {
  const { baseUrl } = assertAllowedLoadtestTarget(baseUrlInput)
  if (!Number.isInteger(users) || users < 2 || users > 1000) {
    throw new Error('users must be an integer between 2 and 1000')
  }
  if (typeof sessionSeed !== 'string' || !sessionSeed.trim()) {
    throw new Error('LOADTEST_SESSION_SEED is required')
  }
  if (typeof betterAuthSecret !== 'string' || !betterAuthSecret.trim()) {
    throw new Error('STAGING_BETTER_AUTH_SECRET is required')
  }

  return Array.from({ length: users }, (_, index) => {
    const userId = loadtestStaticUserId(index)
    const sessionId = loadtestStaticSessionId(index)
    const name = loadtestAccountName(index, { emailPrefix })
    const email = loadtestAccountEmail(index, { emailPrefix, emailDomain })
    const discriminator = loadtestStaticDiscriminator(index)
    const token = deriveStaticSessionToken(sessionSeed, index)
    const cookie = signBetterAuthSessionCookie(token, betterAuthSecret, baseUrl)
    return {
      ok: true,
      index,
      userId,
      sessionId,
      name,
      email,
      discriminator,
      token,
      cookie,
      created: false,
    }
  })
}

export async function verifyStaticSession(baseUrl, account, timeoutMs = 15000) {
  const response = await fetch(new URL('/api/auth/get-session', baseUrl), {
    method: 'GET',
    headers: {
      Cookie: account.cookie,
      Origin: new URL(baseUrl).origin,
    },
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  })
  const text = await response.text()
  let data = null
  try { data = JSON.parse(text) } catch {}
  if (!response.ok || data?.user?.id !== account.userId) {
    throw new Error(`Static session verification failed at /api/auth/get-session (HTTP ${response.status}; expected user ${account.userId}, got ${data?.user?.id ?? 'null'})`)
  }
}

function sqlStringLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function chunkRows(items, size) {
  const chunks = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

export function buildStaticD1SeedSql(accounts, { nowIso = new Date().toISOString(), expiresAt = STATIC_SESSION_EXPIRES_AT } = {}) {
  const statements = []
  const nowLit = sqlStringLiteral(nowIso)
  const expiresLit = sqlStringLiteral(expiresAt)

  for (const batch of chunkRows(accounts, STATIC_D1_MAX_ROWS_PER_STATEMENT)) {
    const values = batch
      .map(row => `(${sqlStringLiteral(row.userId)}, ${sqlStringLiteral(row.name)}, ${sqlStringLiteral(row.email)}, 1, 0, ${nowLit}, ${nowLit}, 0, ${sqlStringLiteral(row.discriminator)})`)
      .join(',\n  ')
    statements.push(
      'INSERT INTO "user" ("id", "name", "email", "emailVerified", "avatarVersion", "createdAt", "updatedAt", "isBot", "discriminator") VALUES\n' +
      `  ${values}\n` +
      'ON CONFLICT("id") DO UPDATE SET\n' +
      '  "name" = excluded."name",\n' +
      '  "email" = excluded."email",\n' +
      '  "emailVerified" = 1,\n' +
      '  "updatedAt" = excluded."updatedAt",\n' +
      '  "deletedAt" = NULL,\n' +
      '  "discriminator" = excluded."discriminator";',
    )
  }

  for (const batch of chunkRows(accounts, STATIC_D1_MAX_ROWS_PER_STATEMENT)) {
    const values = batch
      .map(row => `(${sqlStringLiteral(row.sessionId)}, ${sqlStringLiteral(row.userId)}, ${sqlStringLiteral(row.token)}, ${expiresLit}, ${nowLit}, ${nowLit})`)
      .join(',\n  ')
    statements.push(
      'INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt") VALUES\n' +
      `  ${values}\n` +
      'ON CONFLICT("id") DO UPDATE SET\n' +
      '  "userId" = excluded."userId",\n' +
      '  "token" = excluded."token",\n' +
      '  "expiresAt" = excluded."expiresAt",\n' +
      '  "updatedAt" = excluded."updatedAt";',
    )
  }

  return `${statements.join('\n\n')}\n`
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')

export function resolveWranglerBin({ wranglerBin, env = process.env, cwd = process.cwd() } = {}) {
  const configured = wranglerBin || env.WRANGLER_BIN
  if (configured) return configured
  const binName = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler'
  for (const root of [cwd, REPO_ROOT]) {
    const candidate = join(root, 'node_modules', '.bin', binName)
    if (existsSync(candidate)) return candidate
  }
  return 'wrangler'
}

export async function seedStaticD1ViaWrangler({
  accounts,
  d1DatabaseName = EXPECTED_STAGING_D1_NAME,
  wranglerConfig,
  wranglerEnv = 'staging',
  wranglerBin,
  timeoutMs = 120000,
  executeWrangler,
}) {
  if (d1DatabaseName !== EXPECTED_STAGING_D1_NAME) {
    throw new Error(`Refusing D1 database "${d1DatabaseName}"; --seed-d1 only allows "${EXPECTED_STAGING_D1_NAME}"`)
  }
  const sql = buildStaticD1SeedSql(accounts)
  const tmpDir = await mkdtemp(join(os.tmpdir(), 'alook-loadtest-d1-'))
  const sqlPath = join(tmpDir, 'seed-static-sessions.sql')
  try {
    await writeFile(sqlPath, sql, { mode: 0o600 })
    const args = ['d1', 'execute', EXPECTED_STAGING_D1_NAME, '--remote', '--yes', '--file', sqlPath]
    if (wranglerConfig) {
      args.push('--config', wranglerConfig)
      if (wranglerEnv) args.push('--env', wranglerEnv)
    }
    if (executeWrangler) {
      await executeWrangler({ args, sqlPath, sql })
    } else {
      const bin = resolveWranglerBin({ wranglerBin })
      await execFileAsync(bin, args, { timeout: timeoutMs })
    }
    return {
      databaseName: EXPECTED_STAGING_D1_NAME,
      seededUsers: accounts.length,
      seededSessions: accounts.length,
      expiresAt: STATIC_SESSION_EXPIRES_AT,
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true })
  }
}
