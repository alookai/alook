import {
  COMMUNITY_CONTRACT_HEADER,
  COMMUNITY_CONTRACT_VERSION,
  communityBrowserEventBatchType,
} from '@alook/shared/community-contract'
import {
  assertCommunityContractVersion,
  readChannelEnvelope,
  readAccessMembers,
  fixtureErrorCode,
} from './community-contract.mjs'
import { setTimeout as sleep } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'

const COMMUNITY_WS_EVENT_BATCH_TYPE = communityBrowserEventBatchType(COMMUNITY_CONTRACT_VERSION)

export async function api(baseUrl, account, path, { method = 'GET', body, timeoutMs = 15000, requestId, communityContractVersion } = {}) {
  const community = new URL(path, baseUrl).pathname.startsWith('/api/community/')
  if (community) assertCommunityContractVersion(communityContractVersion)
  const encoded = body === undefined ? undefined : JSON.stringify(body)
  const started = performance.now()
  const response = await fetch(new URL(path, baseUrl), {
    method, redirect: 'error', headers: { Cookie: account.cookie, Origin: new URL(baseUrl).origin,
      'Content-Type': 'application/json', ...(community ? { [COMMUNITY_CONTRACT_HEADER]: String(communityContractVersion) } : {}), ...(requestId ? { 'x-alook-benchmark-id': requestId } : {}) },
    body: encoded, signal: AbortSignal.timeout(timeoutMs),
  })
  const bytes = Buffer.from(await response.arrayBuffer())
  const wallMs = performance.now() - started
  let data = null
  let parseError = false
  try { data = JSON.parse(bytes.toString('utf8')) } catch { parseError = true }
  return { status: response.status, ok: response.ok, protocolError: community && response.headers.get(COMMUNITY_CONTRACT_HEADER) !== String(communityContractVersion), data, parseError, wallMs,
    requestBodyBytes: encoded === undefined ? 0 : Buffer.byteLength(encoded), responseBodyBytes: bytes.byteLength,
    serverTimingHeader: response.headers.get('server-timing') ?? null }
}

async function checked(config, account, path, options) {
  const result = await api(config.baseUrl, account, path, { ...options, communityContractVersion: config.communityContractVersion })
  if (!result.ok || result.parseError || result.protocolError) throw new Error(`Fixture API failed: ${options?.method ?? 'GET'} ${path} (${result.status}; ${fixtureErrorCode(result.data)})`)
  return result.data
}

export async function prepareFixture(config, create = false) {
  assertCommunityContractVersion(config.communityContractVersion)
  const { fixture } = config
  if (!Array.isArray(fixture.accounts) || fixture.accounts.some(a => typeof a.cookie !== 'string' || !a.cookie || typeof a.userId !== 'string' || !a.userId)) throw new Error('Fixture requires accounts with cookie and userId')
  if (new Set(fixture.accounts.map(a => a.userId)).size !== fixture.accounts.length) throw new Error('Fixture accounts must be distinct')
  for (const [key, min, max] of [['receivers', 1, 1000], ['expectedMembers', 2, 10000], ['historyLimit', 1, 100]]) if (!Number.isInteger(config[key]) || config[key] < min || config[key] > max) throw new Error(`Invalid ${key}`)
  if (!Array.isArray(config.payloadBytes) || !config.payloadBytes.length || config.payloadBytes.some(n => !Number.isInteger(n) || n < 1 || n > 100000)) throw new Error('Invalid payloadBytes')
  if (fixture.accounts.length <= config.receivers) throw new Error('Fixture requires a sender plus configured receivers')
  const sender = fixture.accounts[0]
  if (create) {
    if (fixture.accounts.length !== config.expectedMembers) throw new Error('Creation requires exactly expectedMembers fixture accounts')
    const server = await checked(config, sender, '/api/community/servers', { method: 'POST', body: { name: `benchmark-${randomUUID().slice(0, 8)}` } })
    fixture.serverId = server.server.id
    const invite = await checked(config, sender, `/api/community/servers/${fixture.serverId}/invites`, { method: 'POST', body: {} })
    for (const account of fixture.accounts.slice(1)) {
      await checked(config, account, `/api/community/invites/${invite.invite.token}/join`, { method: 'POST' })
      await sleep(config.intervalMs)
    }
    const channel = await checked(config, sender, '/api/community/channels', { method: 'POST', body: { serverId: fixture.serverId, name: 'benchmark', type: 'text' } })
    fixture.channelId = channel.channel.id
  }
  if (!fixture.serverId || !fixture.channelId) throw new Error('Fixture needs serverId/channelId; run setup first')
  const channel = readChannelEnvelope(await checked(config, sender, `/api/community/channels/${fixture.channelId}`), fixture.channelId, config.communityContractVersion)
  if (channel.serverId !== fixture.serverId || channel.type !== 'text' || channel.parentChannelId || channel.categoryId) throw new Error('First version requires a top-level text channel in the configured server')
  const audience = await checked(config, sender, `/api/community/channels/${fixture.channelId}/members?relation=access`)
  const visible = new Set(readAccessMembers(audience, fixture.channelId, config.communityContractVersion).map(member => member.userId))
  const members = new Set()
  let cursor
  const seen = new Set()
  do {
    const path = `/api/community/servers/${fixture.serverId}/members?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
    const page = await checked(config, sender, path)
    if (!Array.isArray(page.members)) throw new Error('Invalid member page')
    for (const member of page.members) members.add(member.userId)
    cursor = page.hasMore ? page.cursor : undefined
    if (page.hasMore && (!cursor || seen.has(cursor))) throw new Error('Invalid member pagination')
    seen.add(cursor)
  } while (cursor)
  if (visible.size !== config.expectedMembers || [...visible].some(id => !members.has(id))) throw new Error('Channel audience does not match the expected server audience')
  if (members.size !== config.expectedMembers) throw new Error(`Observed ${members.size} server members; expected ${config.expectedMembers}`)
  for (const account of fixture.accounts.slice(0, config.receivers + 1)) {
    if (!members.has(account.userId)) throw new Error('A measured account is not a server member')
    await checked(config, account, `/api/community/channels/${fixture.channelId}/messages?limit=1`)
  }
  return { serverMembers: members.size, visibleMembers: visible.size, channelType: channel.type, measuredReceivers: config.receivers, channelId: fixture.channelId, serverId: fixture.serverId }
}

export function messageEvents(frame) {
  const events = frame?.type === COMMUNITY_WS_EVENT_BATCH_TYPE ? frame.events : [frame]
  if (!Array.isArray(events)) return []
  return events.filter(event => event?.type === 'community:message.create' && typeof event.message?.id === 'string')
}

export async function connectReceiver(config, account, index, onMessage) {
  const communityContract = config.communityContractVersion ?? COMMUNITY_CONTRACT_VERSION
  assertCommunityContractVersion(communityContract)
  const auth = await checked(config, account, '/api/ws/token')
  if (auth.userId !== account.userId) throw new Error('WS fixture identity mismatch')
  const url = config.wsUrl ?? `${config.baseUrl.replace(/^http/, 'ws')}/api/ws/user`
  const endpoint = new URL(url)
  endpoint.searchParams.set('userId', auth.userId)
  const socket = new WebSocket(endpoint)
  let ready = false
  let closed = false
  let protocolErrors = 0
  const handshake = new Promise((resolve, reject) => {
    let settled = false
    const fail = error => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    }
    const timeout = setTimeout(() => { fail(new Error('WS auth timeout')); socket.close() }, config.timeoutMs)
    socket.addEventListener('open', () => socket.send(JSON.stringify({ type: 'auth', token: auth.token, communityContract })))
    socket.addEventListener('message', event => {
      const at = performance.now()
      if (event.data === 'pong') return
      if (typeof event.data !== 'string') { protocolErrors++; return }
      let frame
      try { frame = JSON.parse(event.data) } catch { protocolErrors++; return }
      if (frame.type === 'auth.ok') {
        if (!settled) {
          ready = true
          settled = true
          clearTimeout(timeout)
          resolve()
        }
        return
      }
      if (frame.type === 'auth.error') {
        const detail = typeof frame.error === 'string' && frame.error.trim() ? frame.error.trim() : 'authentication rejected'
        const contractInfo = typeof frame.communityContract === 'number' ? ` (server communityContract=${frame.communityContract})` : ''
        fail(new Error(`WS auth.error: ${detail}${contractInfo}`))
        return
      }
      if (!ready) return
      for (const message of messageEvents(frame)) onMessage({ receiver: index, messageId: message.message.id,
        channelId: message.channelId, clientNonce: message.message.clientNonce, at, frameBytes: Buffer.byteLength(event.data) })
    })
    socket.addEventListener('error', () => { if (!ready) fail(new Error('WS connection failed')) })
    socket.addEventListener('close', event => {
      closed = true
      if (!ready) {
        const code = typeof event?.code === 'number' ? event.code : 'unknown'
        const reason = typeof event?.reason === 'string' && event.reason.trim() ? `: ${event.reason.trim()}` : ''
        fail(new Error(`WS closed before authentication (code ${code}${reason})`))
      }
    })
  })
  try { await handshake } catch (error) { socket.close(); throw error }
  const heartbeat = setInterval(() => { if (socket.readyState === WebSocket.OPEN) socket.send('ping') }, 20000)
  return { state: () => ({ ready, closed, protocolErrors }), close: () => { clearInterval(heartbeat); socket.close() } }
}
