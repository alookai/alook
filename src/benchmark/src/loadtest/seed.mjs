import { api } from '../client.mjs'
import { COMMUNITY_CONTRACT_VERSION, fixtureErrorCode, readAccessMembers, readChannelEnvelope } from '../community-contract.mjs'
import {
  DEFAULT_LOADTEST_BASE_URL,
  DEFAULT_LOADTEST_CHANNEL_NAME,
  DEFAULT_LOADTEST_EMAIL_DOMAIN,
  DEFAULT_LOADTEST_EMAIL_PREFIX,
  DEFAULT_LOADTEST_SERVER_NAME,
  assertAllowedLoadtestTarget,
  assertLoadtestPassword,
  ensureLoadtestAccount,
  mapWithConcurrency,
} from './auth.mjs'
import {
  buildStaticSessionAccounts,
  resolveAuthMode,
  resolveStaticSessionConfig,
  seedStaticD1ViaWrangler,
  verifyStaticSession,
} from './static-session.mjs'

async function checkedApi(baseUrl, account, path, options = {}) {
  const result = await api(baseUrl, account, path, {
    ...options,
    communityContractVersion: COMMUNITY_CONTRACT_VERSION,
  })
  if (!result.ok || result.parseError || result.protocolError) {
    throw new Error(`Load-test API failed: ${options.method ?? 'GET'} ${path} (${result.status}; ${fixtureErrorCode(result.data)})`)
  }
  return result.data
}

export async function listServerMembers(baseUrl, account, serverId, timeoutMs) {
  const members = new Set()
  let cursor
  const seen = new Set()
  do {
    const path = `/api/community/servers/${encodeURIComponent(serverId)}/members?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
    const page = await checkedApi(baseUrl, account, path, { timeoutMs })
    if (!Array.isArray(page.members)) throw new Error('Invalid member page response')
    for (const member of page.members) {
      if (typeof member?.userId === 'string') members.add(member.userId)
    }
    cursor = page.hasMore ? page.cursor : undefined
    if (page.hasMore && (!cursor || seen.has(cursor))) throw new Error('Invalid member pagination cursor')
    if (cursor) seen.add(cursor)
  } while (cursor)
  return members
}

export async function listChannelAccessMembers(baseUrl, account, channelId, timeoutMs) {
  const visible = new Set()
  let cursor
  const seen = new Set()
  do {
    const path = `/api/community/channels/${encodeURIComponent(channelId)}/members?relation=access&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
    const payload = await checkedApi(baseUrl, account, path, { timeoutMs })
    for (const member of readAccessMembers(payload, channelId, COMMUNITY_CONTRACT_VERSION)) {
      visible.add(member.userId)
    }
    const hasMore = payload?.page?.hasMore === true
    const nextCursor = hasMore ? payload?.page?.nextCursor : undefined
    if (hasMore && (typeof nextCursor !== 'string' || !nextCursor || seen.has(nextCursor))) {
      throw new Error('Invalid channel access pagination cursor')
    }
    cursor = hasMore ? nextCursor : undefined
    if (cursor) seen.add(cursor)
  } while (cursor)
  return visible
}

export async function findSeededTarget(baseUrl, owner, { serverName, channelName, timeoutMs }) {
  const serverList = await checkedApi(baseUrl, owner, '/api/community/servers', { timeoutMs })
  const servers = Array.isArray(serverList?.servers) ? serverList.servers : []
  const server = servers.find(item => item?.name === serverName)
  if (!server?.id) return { serverId: null, channelId: null }

  const channelList = await checkedApi(baseUrl, owner, `/api/community/servers/${encodeURIComponent(server.id)}/channels`, { timeoutMs })
  const channels = Array.isArray(channelList?.channels) ? channelList.channels : []
  const channel = channels.find(item =>
    item?.type === 'text' &&
    item?.name === channelName &&
    !item?.parentChannelId &&
    !item?.categoryId,
  )
  return { serverId: server.id, channelId: channel?.id ?? null }
}

async function resolveReusableInviteToken(baseUrl, owner, serverId, neededUses, timeoutMs) {
  const existing = await api(baseUrl, owner, `/api/community/servers/${encodeURIComponent(serverId)}/invites`, {
    communityContractVersion: COMMUNITY_CONTRACT_VERSION,
    timeoutMs,
  })
  if (existing.ok && !existing.parseError && !existing.protocolError && Array.isArray(existing.data?.invites)) {
    const now = Date.now()
    const candidate = existing.data.invites.find(invite => {
      if (typeof invite?.token !== 'string' || !invite.token) return false
      if (invite.expiresAt && Date.parse(invite.expiresAt) <= now + 10 * 60_000) return false
      if (invite.maxUses != null && invite.maxUses - (invite.uses ?? 0) < neededUses) return false
      return true
    })
    if (candidate) return candidate.token
  }
  const created = await checkedApi(baseUrl, owner, `/api/community/servers/${encodeURIComponent(serverId)}/invites`, {
    method: 'POST',
    body: {},
    timeoutMs,
  })
  if (typeof created?.invite?.token !== 'string' || !created.invite.token) {
    throw new Error('Failed to create server invite token')
  }
  return created.invite.token
}

export async function seedLoadtest(rawOptions = {}) {
  const baseUrlInput = rawOptions.baseUrl ?? process.env.LOADTEST_BASE_URL ?? DEFAULT_LOADTEST_BASE_URL
  const { baseUrl } = assertAllowedLoadtestTarget(baseUrlInput)
  const authMode = resolveAuthMode(rawOptions)
  const users = rawOptions.users ?? 300
  const concurrency = rawOptions.concurrency ?? 10
  const timeoutMs = rawOptions.timeoutMs ?? 15000
  const serverName = rawOptions.serverName ?? process.env.LOADTEST_SERVER_NAME ?? DEFAULT_LOADTEST_SERVER_NAME
  const channelName = rawOptions.channelName ?? process.env.LOADTEST_CHANNEL_NAME ?? DEFAULT_LOADTEST_CHANNEL_NAME
  const emailPrefix = rawOptions.emailPrefix ?? process.env.LOADTEST_EMAIL_PREFIX ?? DEFAULT_LOADTEST_EMAIL_PREFIX
  const emailDomain = rawOptions.emailDomain ?? process.env.LOADTEST_EMAIL_DOMAIN ?? DEFAULT_LOADTEST_EMAIL_DOMAIN

  if (!Number.isInteger(users) || users < 2 || users > 1000) {
    throw new Error('users must be an integer between 2 and 1000')
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 50) {
    throw new Error('concurrency must be an integer between 1 and 50')
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 120000) {
    throw new Error('timeoutMs must be an integer between 1000 and 120000')
  }

  let accounts
  let createdAccounts = 0
  let reusedAccounts = 0
  let seededD1 = false
  if (rawOptions.seedD1 && authMode !== 'static-session') {
    throw new Error('--seed-d1 requires static-session mode (set LOADTEST_SESSION_SEED and STAGING_BETTER_AUTH_SECRET)')
  }
  if (authMode === 'static-session') {
    const staticCfg = resolveStaticSessionConfig(rawOptions)
    accounts = buildStaticSessionAccounts({
      baseUrl,
      users,
      sessionSeed: staticCfg.sessionSeed,
      betterAuthSecret: staticCfg.betterAuthSecret,
      emailPrefix,
      emailDomain,
    })
    if (rawOptions.seedD1) {
      await seedStaticD1ViaWrangler({
        accounts,
        d1DatabaseName: rawOptions.d1DatabaseName,
        wranglerConfig: rawOptions.wranglerConfig,
        wranglerEnv: rawOptions.wranglerEnv,
        executeWrangler: rawOptions.executeWrangler,
      })
      seededD1 = true
    }
    await verifyStaticSession(baseUrl, accounts[0], timeoutMs)
    reusedAccounts = accounts.length
  } else {
    const password = assertLoadtestPassword(rawOptions.password ?? process.env.LOADTEST_PASSWORD)
    const indices = Array.from({ length: users }, (_, idx) => idx)
    accounts = await mapWithConcurrency(indices, concurrency, idx =>
      ensureLoadtestAccount(baseUrl, idx, password, { emailPrefix, emailDomain, timeoutMs }),
    )
    createdAccounts = accounts.filter(account => account.created).length
    reusedAccounts = accounts.length - createdAccounts
  }

  const owner = accounts[0]
  let { serverId, channelId } = await findSeededTarget(baseUrl, owner, { serverName, channelName, timeoutMs })
  let createdServer = false
  let createdChannel = false

  if (!serverId) {
    const created = await checkedApi(baseUrl, owner, '/api/community/servers', {
      method: 'POST',
      body: { name: serverName },
      timeoutMs,
    })
    if (typeof created?.server?.id !== 'string') throw new Error('Server creation did not return server.id')
    serverId = created.server.id
    createdServer = true
  }

  if (!channelId) {
    const created = await checkedApi(baseUrl, owner, '/api/community/channels', {
      method: 'POST',
      body: { serverId, name: channelName, type: 'text' },
      timeoutMs,
    })
    if (typeof created?.channel?.id !== 'string') throw new Error('Channel creation did not return channel.id')
    channelId = created.channel.id
    createdChannel = true
  }

  const existingMembers = await listServerMembers(baseUrl, owner, serverId, timeoutMs)
  const missing = accounts.filter(account => !existingMembers.has(account.userId))
  let joinedMembers = 0
  if (missing.length > 0) {
    const inviteToken = await resolveReusableInviteToken(baseUrl, owner, serverId, missing.length, timeoutMs)
    await mapWithConcurrency(missing, concurrency, async account => {
      const response = await api(baseUrl, account, `/api/community/invites/${encodeURIComponent(inviteToken)}/join`, {
        method: 'POST',
        communityContractVersion: COMMUNITY_CONTRACT_VERSION,
        timeoutMs,
      })
      if (response.ok) {
        joinedMembers++
        return
      }
      const errText = typeof response.data?.error === 'string' ? response.data.error : ''
      if (response.status === 400 && /already a member/i.test(errText)) return
      throw new Error(`Account ${account.index + 1} failed to join server (${response.status}; ${fixtureErrorCode(response.data)})`)
    })
  }

  const channelEnvelope = readChannelEnvelope(
    await checkedApi(baseUrl, owner, `/api/community/channels/${encodeURIComponent(channelId)}`, { timeoutMs }),
    channelId,
    COMMUNITY_CONTRACT_VERSION,
  )
  if (channelEnvelope.serverId !== serverId || channelEnvelope.type !== 'text') {
    throw new Error('Seeded channel envelope mismatch')
  }
  const visible = await listChannelAccessMembers(baseUrl, owner, channelId, timeoutMs)
  const missingVisible = accounts.filter(account => !visible.has(account.userId))
  if (missingVisible.length > 0) {
    throw new Error(`Channel access verification failed: ${missingVisible.length} seeded accounts cannot access channel ${channelId}`)
  }

  return {
    baseUrl,
    authMode,
    seededD1,
    serverId,
    serverName,
    channelId,
    channelName,
    users,
    createdAccounts,
    reusedAccounts,
    createdServer,
    createdChannel,
    joinedMembers,
    existingMembers: accounts.length - missing.length,
    verifiedVisibleMembers: visible.size,
  }
}
