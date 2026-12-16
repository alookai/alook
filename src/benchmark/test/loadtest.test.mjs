import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash, createHmac } from 'node:crypto'
import { mkdtemp, readFile, rm, access } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import os from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { assertAllowedLoadtestTarget, DEFAULT_LOADTEST_EMAIL_DOMAIN } from '../src/loadtest/auth.mjs'
import {
  EXPECTED_STAGING_D1_NAME,
  STATIC_SESSION_EXPIRES_AT,
  buildStaticD1SeedSql,
  buildStaticSessionAccounts,
  deriveStaticSessionToken,
  resolveAuthMode,
  seedStaticD1ViaWrangler,
  signBetterAuthSessionCookie,
} from '../src/loadtest/static-session.mjs'
import { parseLoadtestFlags, LOAD_FLAG_SPEC, SEED_FLAG_SPEC } from '../src/loadtest/cli-args.mjs'
import { listLoadScenarios, resolveLoadScenario } from '../src/loadtest/scenarios/index.mjs'
import { seedLoadtest } from '../src/loadtest/seed.mjs'
import { runLoadtest } from '../src/loadtest/runner.mjs'
import { loadtestMarkdown, summarizeLoadtest } from '../src/loadtest/report.mjs'
import {
  computeLoafPhaseSplit,
  computeOutliers,
  computeStageWaterfall,
  computeTimeBuckets,
  parseServerTiming,
  sanitizeError,
  sanitizeUrl,
  summarizeBrowserAttribution,
  summarizeLoafEntries,
} from '../src/loadtest/attribution.mjs'
import { COMMUNITY_CONTRACT_VERSION, COMMUNITY_WS_EVENT_BATCH_TYPE } from '../src/community-contract.mjs'

function sendWsText(socket, payload) {
  if (socket.destroyed) return
  const data = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
  let header
  if (data.length < 126) {
    header = Buffer.from([0x81, data.length])
  } else if (data.length < 65536) {
    header = Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff])
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(data.length), 2)
  }
  socket.write(Buffer.concat([header, data]))
}

function decodeWsClientText(buffer) {
  if (buffer.length < 2) return null
  const masked = (buffer[1] & 0x80) !== 0
  let length = buffer[1] & 0x7f
  let offset = 2
  if (length === 126) {
    if (buffer.length < 4) return null
    length = buffer.readUInt16BE(2)
    offset = 4
  } else if (length === 127) {
    if (buffer.length < 10) return null
    length = Number(buffer.readBigUInt64BE(2))
    offset = 10
  }
  const maskOffset = offset
  if (masked) offset += 4
  if (buffer.length < offset + length) return null
  const payload = Buffer.alloc(length)
  for (let i = 0; i < length; i++) {
    payload[i] = masked ? buffer[offset + i] ^ buffer[maskOffset + (i % 4)] : buffer[offset + i]
  }
  return payload.toString('utf8')
}

async function startMockStagingServer({
  failSendAtSeq = null,
  sendDelayMs = 0,
  dropSubscriberIndex = null,
  rejectWsAuth = null,
  accessPageSize = null,
  loopAccessCursor = false,
  d1BetterAuthSecret = null,
  d1Sessions = null,
  d1Users = null,
  serverTimingForSend = null,
} = {}) {
  const usersByEmail = new Map()
  const usersByCookie = new Map()
  const usersByToken = new Map()
  const servers = new Map()
  const channels = new Map()
  const membersByServer = new Map()
  const invitesByServer = new Map()
  const invitesByToken = new Map()
  const activeSockets = new Set()
  let nextUserSeq = 1
  let nextServerSeq = 1
  let nextChannelSeq = 1
  let nextInviteSeq = 1
  let nextMessageSeq = 1
  let postSendCounter = 0
  let wsAuthCount = 0

  function verifySignedSessionCookie(rawCookie) {
    if (!d1BetterAuthSecret || !d1Sessions || !d1Users) return null
    for (const part of rawCookie.split(';')) {
      const idx = part.indexOf('=')
      if (idx < 1) continue
      const name = part.slice(0, idx).trim()
      if (name !== 'better-auth.session_token' && name !== '__Secure-better-auth.session_token') continue
      const decoded = decodeURIComponent(part.slice(idx + 1).trim())
      const dot = decoded.lastIndexOf('.')
      if (dot < 1) continue
      const token = decoded.slice(0, dot)
      const sig = decoded.slice(dot + 1)
      const expected = createHmac('sha256', d1BetterAuthSecret).update(token).digest('base64')
      if (sig !== expected) continue
      const session = d1Sessions.get(token)
      if (!session || Date.parse(session.expiresAt) <= Date.now()) continue
      return d1Users.get(session.userId) ?? null
    }
    return null
  }

  function readCookieUser(request) {
    const raw = request.headers.cookie ?? ''
    const mintedUser = verifySignedSessionCookie(raw)
    if (mintedUser) return mintedUser
    for (const part of raw.split(';')) {
      const trimmed = part.trim()
      if (usersByCookie.has(trimmed)) return usersByCookie.get(trimmed)
    }
    return null
  }

  async function readJson(request) {
    let body = ''
    for await (const chunk of request) body += chunk
    return body ? JSON.parse(body) : {}
  }

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')

    if (request.method === 'GET' && url.pathname.startsWith('/c/channels/')) {
      const [, , , , channelId] = url.pathname.split('/')
      response.setHeader('Content-Type', 'text/html; charset=utf-8')
      response.end(`<!doctype html>
<html>
  <body>
    <div data-testid="community-composer-input"><div contenteditable="true"></div></div>
    <div id="messages"></div>
    <script>
      (async () => {
        const res = await fetch('/api/ws/token')
        if (!res.ok) return
        const auth = await res.json()
        const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/ws/user?userId=' + encodeURIComponent(auth.userId))
        ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token: auth.token, communityContract: ${COMMUNITY_CONTRACT_VERSION} })))
        ws.addEventListener('message', event => {
          if (event.data === 'pong') return
          const frame = JSON.parse(event.data)
          const events = frame.type === ${JSON.stringify(COMMUNITY_WS_EVENT_BATCH_TYPE)} ? frame.events : [frame]
          for (const item of events) {
            if (item.type === 'community:message.create' && item.channelId === ${JSON.stringify(channelId)}) {
              const row = document.createElement('div')
              row.setAttribute('data-msg-id', item.message.id)
              row.style.minHeight = '16px'
              row.textContent = item.message.content
              document.getElementById('messages').appendChild(row)
            }
          }
        })
      })()
    </script>
  </body>
</html>`)
      return
    }

    response.setHeader('Content-Type', 'application/json')
    if (url.pathname.startsWith('/api/community/')) {
      assert.equal(request.headers['x-alook-community-contract'], String(COMMUNITY_CONTRACT_VERSION))
      response.setHeader('X-Alook-Community-Contract', String(COMMUNITY_CONTRACT_VERSION))
    }

    if (request.method === 'POST' && url.pathname === '/api/auth/sign-up/email') {
      const body = await readJson(request)
      if (usersByEmail.has(body.email)) {
        response.statusCode = 422
        response.end(JSON.stringify({ code: 'USER_ALREADY_EXISTS' }))
        return
      }
      const user = { id: `u_${nextUserSeq++}`, email: body.email, name: body.name, password: body.password }
      const cookiePair = `session=secret-session-${user.id}`
      usersByEmail.set(body.email, user)
      usersByCookie.set(cookiePair, user)
      response.setHeader('Set-Cookie', [`${cookiePair}; Path=/; HttpOnly`, 'is_new_signup=email; Path=/'])
      response.end(JSON.stringify({ user: { id: user.id, email: user.email, name: user.name } }))
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/auth/sign-in/email') {
      const body = await readJson(request)
      const user = usersByEmail.get(body.email)
      if (!user || user.password !== body.password) {
        response.statusCode = 401
        response.end(JSON.stringify({ code: 'INVALID_EMAIL_OR_PASSWORD' }))
        return
      }
      const cookiePair = `session=secret-session-${user.id}`
      usersByCookie.set(cookiePair, user)
      response.setHeader('Set-Cookie', [`${cookiePair}; Path=/; HttpOnly`, 'is_sign_in=email; Path=/'])
      response.end(JSON.stringify({ user: { id: user.id, email: user.email, name: user.name } }))
      return
    }

    const actor = readCookieUser(request)
    if (request.method === 'GET' && url.pathname === '/api/auth/get-session') {
      if (!actor) {
        response.end(JSON.stringify(null))
        return
      }
      response.end(JSON.stringify({ user: { id: actor.id, email: actor.email, name: actor.name }, session: { userId: actor.id } }))
      return
    }
    if (!actor) {
      response.statusCode = 401
      response.end(JSON.stringify({ error: 'unauthorized' }))
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/ws/token') {
      const token = `secret-ws-token-${actor.id}`
      usersByToken.set(token, actor)
      response.end(JSON.stringify({ userId: actor.id, token }))
      return
    }

    if (request.method === 'GET' && url.pathname === '/api/community/servers') {
      const list = [...servers.values()].filter(item => membersByServer.get(item.id)?.has(actor.id))
      response.end(JSON.stringify({ servers: list }))
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/community/servers') {
      const body = await readJson(request)
      const srv = { id: `srv_${nextServerSeq++}`, name: body.name }
      servers.set(srv.id, srv)
      membersByServer.set(srv.id, new Set([actor.id]))
      invitesByServer.set(srv.id, [])
      response.statusCode = 201
      response.end(JSON.stringify({ server: srv }))
      return
    }

    const serverChannelsMatch = url.pathname.match(/^\/api\/community\/servers\/([^/]+)\/channels$/)
    if (request.method === 'GET' && serverChannelsMatch) {
      const serverId = decodeURIComponent(serverChannelsMatch[1])
      const list = [...channels.values()].filter(ch => ch.serverId === serverId)
      response.end(JSON.stringify({ channels: list }))
      return
    }

    const serverMembersMatch = url.pathname.match(/^\/api\/community\/servers\/([^/]+)\/members$/)
    if (request.method === 'GET' && serverMembersMatch) {
      const serverId = decodeURIComponent(serverMembersMatch[1])
      const all = [...(membersByServer.get(serverId) ?? [])].map(userId => ({ userId }))
      response.end(JSON.stringify({ members: all, hasMore: false }))
      return
    }

    const serverInvitesMatch = url.pathname.match(/^\/api\/community\/servers\/([^/]+)\/invites$/)
    if (serverInvitesMatch) {
      const serverId = decodeURIComponent(serverInvitesMatch[1])
      if (request.method === 'GET') {
        response.end(JSON.stringify({ contractVersion: COMMUNITY_CONTRACT_VERSION, serverId, invites: invitesByServer.get(serverId) ?? [] }))
        return
      }
      if (request.method === 'POST') {
        const invite = { id: `inv_${nextInviteSeq}`, token: `secret-invite-token-${nextInviteSeq}`, serverId, maxUses: null, uses: 0, expiresAt: null }
        nextInviteSeq++
        invitesByServer.get(serverId).push(invite)
        invitesByToken.set(invite.token, invite)
        response.statusCode = 201
        response.end(JSON.stringify({ invite }))
        return
      }
    }

    const joinMatch = url.pathname.match(/^\/api\/community\/invites\/([^/]+)\/join$/)
    if (request.method === 'POST' && joinMatch) {
      const token = decodeURIComponent(joinMatch[1])
      const invite = invitesByToken.get(token)
      if (!invite) {
        response.statusCode = 400
        response.end(JSON.stringify({ error: 'Invalid invite' }))
        return
      }
      const set = membersByServer.get(invite.serverId)
      if (set.has(actor.id)) {
        response.statusCode = 400
        response.end(JSON.stringify({ error: 'Already a member' }))
        return
      }
      set.add(actor.id)
      invite.uses++
      response.end(JSON.stringify({ member: { userId: actor.id }, serverId: invite.serverId }))
      return
    }

    if (request.method === 'POST' && url.pathname === '/api/community/channels') {
      const body = await readJson(request)
      const ch = { id: `ch_${nextChannelSeq++}`, serverId: body.serverId, name: body.name, type: body.type ?? 'text', parentChannelId: null, categoryId: null }
      channels.set(ch.id, ch)
      response.statusCode = 201
      response.end(JSON.stringify({ channel: ch }))
      return
    }

    const channelAccessMatch = url.pathname.match(/^\/api\/community\/channels\/([^/]+)\/members$/)
    if (request.method === 'GET' && channelAccessMatch) {
      const channelId = decodeURIComponent(channelAccessMatch[1])
      const ch = channels.get(channelId)
      const sortedIds = [...(membersByServer.get(ch.serverId) ?? [])].sort()
      if (accessPageSize !== null) {
        const cursor = url.searchParams.get('cursor')
        const afterCursor = cursor && !loopAccessCursor ? sortedIds.filter(id => id > cursor) : sortedIds
        const slice = afterCursor.slice(0, accessPageSize)
        const hasMore = loopAccessCursor || afterCursor.length > accessPageSize
        const nextCursor = hasMore ? (loopAccessCursor ? 'stuck-cursor' : slice[slice.length - 1]) : null
        response.end(JSON.stringify({
          contractVersion: COMMUNITY_CONTRACT_VERSION,
          channelId,
          relation: 'access',
          members: slice.map(userId => ({ userId })),
          page: { hasMore, nextCursor },
        }))
        return
      }
      const members = sortedIds.map(userId => ({ userId }))
      response.end(JSON.stringify({ contractVersion: COMMUNITY_CONTRACT_VERSION, channelId, relation: 'access', members }))
      return
    }

    const channelMessagesMatch = url.pathname.match(/^\/api\/community\/channels\/([^/]+)\/messages$/)
    if (request.method === 'POST' && channelMessagesMatch) {
      const channelId = decodeURIComponent(channelMessagesMatch[1])
      const body = await readJson(request)
      const seqIndex = postSendCounter++
      if (failSendAtSeq !== null && seqIndex === failSendAtSeq) {
        response.statusCode = 429
        response.end(JSON.stringify({ error: 'rate limited' }))
        return
      }
      if (sendDelayMs > 0) await new Promise(resolve => setTimeout(resolve, sendDelayMs))
      const message = { id: `msg_${nextMessageSeq++}`, clientNonce: body.nonce, content: body.content }
      const batch = {
        type: COMMUNITY_WS_EVENT_BATCH_TYPE,
        events: [{ type: 'community:message.create', channelId, message }],
      }
      for (const client of activeSockets) {
        if (client.authed && !client.socket.destroyed) sendWsText(client.socket, batch)
      }
      if (typeof serverTimingForSend === 'function') {
        const header = serverTimingForSend(seqIndex)
        if (header) response.setHeader('Server-Timing', header)
      }
      response.statusCode = 201
      response.end(JSON.stringify({ message }))
      return
    }

    const channelEnvelopeMatch = url.pathname.match(/^\/api\/community\/channels\/([^/]+)$/)
    if (request.method === 'GET' && channelEnvelopeMatch) {
      const channelId = decodeURIComponent(channelEnvelopeMatch[1])
      const ch = channels.get(channelId)
      response.end(JSON.stringify({
        contractVersion: COMMUNITY_CONTRACT_VERSION,
        channelId,
        channel: ch,
        access: { channelId, canRead: true, canSend: true, canCreateDiscussion: false },
      }))
      return
    }

    response.statusCode = 404
    response.end(JSON.stringify({ error: 'not found' }))
  })

  server.on('upgrade', (request, socket) => {
    const accept = createHash('sha1')
      .update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
      .digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const client = { socket, authed: false }
    activeSockets.add(client)
    socket.on('close', () => activeSockets.delete(client))
    socket.on('data', chunk => {
      const text = decodeWsClientText(chunk)
      if (!text) return
      if (text === 'ping') { sendWsText(socket, 'pong'); return }
      try {
        const frame = JSON.parse(text)
        if (frame.type === 'auth') {
          if (rejectWsAuth) {
            sendWsText(socket, { type: 'auth.error', error: rejectWsAuth, communityContract: COMMUNITY_CONTRACT_VERSION })
            socket.end()
            return
          }
          if (frame.communityContract !== COMMUNITY_CONTRACT_VERSION) {
            sendWsText(socket, { type: 'auth.error', error: 'Unsupported community contract', communityContract: COMMUNITY_CONTRACT_VERSION })
            socket.end()
            return
          }
          if (usersByToken.has(frame.token)) {
            client.authed = true
            const myIndex = wsAuthCount++
            sendWsText(socket, { type: 'auth.ok', communityContract: COMMUNITY_CONTRACT_VERSION })
            if (dropSubscriberIndex !== null && myIndex === dropSubscriberIndex) {
              setTimeout(() => socket.destroy(), 30)
            }
          }
        }
      } catch {}
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stats: () => ({
      users: usersByEmail.size,
      servers: servers.size,
      channels: channels.size,
      invites: invitesByToken.size,
    }),
    async close() {
      for (const client of activeSockets) client.socket.destroy()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test('hard-refuses production alook.ai targets and non-staging hosts while allowing staging and loopback', () => {
  for (const bad of [
    'https://alook.ai',
    'https://www.alook.ai',
    'https://app.alook.ai',
    'https://api.alook.ai',
    'http://staging.alook.ai',
    'https://example.com',
  ]) {
    assert.throws(() => assertAllowedLoadtestTarget(bad), /Refusing|TLS|Unsupported/)
  }
  assert.throws(
    () => assertAllowedLoadtestTarget('https://staging.alook.ai', 'wss://alook.ai/api/ws/user'),
    /Refusing production/,
  )

  assert.deepEqual(assertAllowedLoadtestTarget('https://staging.alook.ai'), {
    baseUrl: 'https://staging.alook.ai',
    wsUrl: 'wss://staging.alook.ai/api/ws/user',
  })
  assert.deepEqual(assertAllowedLoadtestTarget('http://127.0.0.1:3000'), {
    baseUrl: 'http://127.0.0.1:3000',
    wsUrl: 'ws://127.0.0.1:3000/api/ws/user',
  })
})

test('scenario registry exposes channel-broadcast-300 defaults and parses CLI flags strictly', () => {
  assert.ok(listLoadScenarios().includes('channel-broadcast-300'))
  const scenario = resolveLoadScenario('channel-broadcast-300')
  assert.equal(scenario.defaults.users, 300)
  assert.equal(scenario.defaults.durationSec, 60)
  assert.equal(scenario.defaults.ratePerSec, 1)
  assert.equal(scenario.defaults.browserProbes, 2)
  assert.throws(() => resolveLoadScenario('nonexistent'), /Unknown load scenario/)

  assert.deepEqual(
    parseLoadtestFlags(['--users', '50', '--rate-per-sec=2.5', '--seed-if-missing'], LOAD_FLAG_SPEC),
    { users: 50, ratePerSec: 2.5, seedIfMissing: true },
  )
  assert.deepEqual(
    parseLoadtestFlags(['--base-url', 'https://staging.alook.ai', '--users=10'], SEED_FLAG_SPEC),
    { baseUrl: 'https://staging.alook.ai', users: 10 },
  )
  assert.throws(() => parseLoadtestFlags(['--unknown', '1'], LOAD_FLAG_SPEC), /Unknown option/)
  assert.throws(() => parseLoadtestFlags(['--users', 'abc'], LOAD_FLAG_SPEC), /Invalid integer/)
})

test('seedLoadtest is idempotent across re-runs and reuses existing server, channel, and invite', async () => {
  const mock = await startMockStagingServer()
  try {
    const first = await seedLoadtest({
      baseUrl: mock.baseUrl,
      password: 'loadtest-password-123',
      users: 5,
      concurrency: 3,
    })
    assert.equal(first.createdAccounts, 5)
    assert.equal(first.reusedAccounts, 0)
    assert.equal(first.createdServer, true)
    assert.equal(first.createdChannel, true)
    assert.equal(first.joinedMembers, 4)
    assert.equal(first.verifiedVisibleMembers, 5)

    const second = await seedLoadtest({
      baseUrl: mock.baseUrl,
      password: 'loadtest-password-123',
      users: 5,
      concurrency: 3,
    })
    assert.equal(second.createdAccounts, 0)
    assert.equal(second.reusedAccounts, 5)
    assert.equal(second.createdServer, false)
    assert.equal(second.createdChannel, false)
    assert.equal(second.joinedMembers, 0)
    assert.equal(second.serverId, first.serverId)
    assert.equal(second.channelId, first.channelId)
    assert.deepEqual(mock.stats(), { users: 5, servers: 1, channels: 1, invites: 1 })

    const expanded = await seedLoadtest({
      baseUrl: mock.baseUrl,
      password: 'loadtest-password-123',
      users: 7,
      concurrency: 3,
    })
    assert.equal(expanded.createdAccounts, 2)
    assert.equal(expanded.reusedAccounts, 5)
    assert.equal(expanded.joinedMembers, 2)
    assert.equal(expanded.verifiedVisibleMembers, 7)
    assert.deepEqual(mock.stats(), { users: 7, servers: 1, channels: 1, invites: 1 })
  } finally {
    await mock.close()
  }
})

test('seedLoadtest paginates multi-page channel access rosters via page.hasMore/nextCursor and rejects looping cursors', async () => {
  const paginatedMock = await startMockStagingServer({ accessPageSize: 2 })
  try {
    const seeded = await seedLoadtest({
      baseUrl: paginatedMock.baseUrl,
      password: 'loadtest-password-123',
      users: 5,
      concurrency: 3,
    })
    assert.equal(seeded.verifiedVisibleMembers, 5)
  } finally {
    await paginatedMock.close()
  }

  const loopMock = await startMockStagingServer({ accessPageSize: 2, loopAccessCursor: true })
  try {
    await assert.rejects(
      seedLoadtest({
        baseUrl: loopMock.baseUrl,
        password: 'loadtest-password-123',
        users: 5,
        concurrency: 3,
      }),
      /Invalid channel access pagination cursor/,
    )
  } finally {
    await loopMock.close()
  }
})

test('channel-broadcast-300 control runs N-probes WS subscribers + browser probes and keeps secrets out of artifacts', async t => {
  const mock = await startMockStagingServer()
  const outDir = await mkdtemp(join(os.tmpdir(), 'loadtest-e2e-'))
  const password = 'super-secret-loadtest-password'

  // Deterministic fake Chromium context so `npm run check` verifies the full
  // browser-probe lifecycle, clock sync, WS capture, DOM drain, and cleanup
  // without requiring a downloaded browser binary. Real Chromium execution is
  // verified by `test/loadtest-browser.control.mjs`.
  const closedContexts = []
  let closedBrowser = 0
  t.mock.method(chromium, 'launch', async () => ({
    version: () => 'fixture-chromium',
    async close() { closedBrowser++ },
    async newContext() {
      const cookies = []
      const pendingDom = []
      let wsSocket = null
      const pageHandlers = new Map()
      const emitPage = (event, arg) => {
        for (const fn of pageHandlers.get(event) ?? []) fn(arg)
      }
      return {
        async addCookies(list) { cookies.push(...list) },
        async close() {
          if (wsSocket) wsSocket.close()
          closedContexts.push(cookies.length)
        },
        async newPage() {
          return {
            on(event, fn) {
              const list = pageHandlers.get(event) ?? []
              list.push(fn)
              pageHandlers.set(event, list)
            },
            locator() {
              return {
                async waitFor() {},
                async isVisible() { return false },
                async click() {},
              }
            },
            async goto(targetUrl) {
              const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ')
              const tokenRes = await fetch(new URL('/api/ws/token', targetUrl), {
                headers: { Cookie: cookieHeader },
              })
              const auth = await tokenRes.json()
              const wsUrl = new URL('/api/ws/user', targetUrl)
              wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
              wsUrl.searchParams.set('userId', auth.userId)
              const wsHandlers = new Map()
              const emitWs = (event, arg) => {
                for (const fn of wsHandlers.get(event) ?? []) fn(arg)
              }
              const fakeSocket = {
                on(event, fn) {
                  const list = wsHandlers.get(event) ?? []
                  list.push(fn)
                  wsHandlers.set(event, list)
                },
              }
              emitPage('websocket', fakeSocket)
              wsSocket = new WebSocket(wsUrl)
              wsSocket.addEventListener('open', () => {
                wsSocket.send(JSON.stringify({ type: 'auth', token: auth.token, communityContract: COMMUNITY_CONTRACT_VERSION }))
              })
              wsSocket.addEventListener('message', event => {
                emitWs('framereceived', { payload: event.data })
                try {
                  const parsed = JSON.parse(event.data)
                  const events = parsed.type === COMMUNITY_WS_EVENT_BATCH_TYPE ? parsed.events : [parsed]
                  for (const item of events) {
                    if (item.type === 'community:message.create') {
                      const match = /lt:[a-f0-9-]+:(\d+):/.exec(item.message.content ?? '')
                      if (match) {
                        const now = performance.timeOrigin + performance.now()
                        pendingDom.push({ seq: Number(match[1]), messageId: item.message.id, visibleMs: now, nextFrameMs: now + 2 })
                      }
                    }
                  }
                } catch {}
              })
              wsSocket.addEventListener('close', () => emitWs('close'))
            },
            async evaluate(fn, arg) {
              if (typeof fn === 'function' && fn.toString().includes('performance.timeOrigin + performance.now()') && arg === undefined) {
                return performance.timeOrigin + performance.now()
              }
              if (typeof fn === 'function' && fn.toString().includes('__LOADTEST_PROBE__')) {
                if (typeof arg === 'boolean') return pendingDom.splice(0, pendingDom.length)
                return undefined
              }
              return undefined
            },
          }
        },
      }
    },
  }))

  try {
    const { report } = await runLoadtest({
      scenario: 'channel-broadcast-300',
      baseUrl: mock.baseUrl,
      password,
      users: 5,
      durationSec: 1,
      ratePerSec: 3,
      browserProbes: 2,
      payloadBytes: 96,
      drainMs: 3000,
      timeoutMs: 15000,
      seedIfMissing: true,
      outDir,
    })

    assert.equal(report.http.attempted, 3)
    assert.equal(report.http.succeeded, 3)
    assert.equal(report.http.failed, 0)
    assert.ok(Number.isFinite(report.http.ackMs.p50))
    assert.ok(Number.isFinite(report.http.ackMs.p95))
    assert.ok(Number.isFinite(report.http.ackMs.p99))

    assert.equal(report.ws.targetSubscribers, 3)
    assert.equal(report.ws.connectedSubscribers, 3)
    assert.equal(report.ws.unexpectedDrops, 0)
    assert.equal(report.ws.expectedDeliveries, 9)
    assert.equal(report.ws.delivered, 9)
    assert.equal(report.ws.dropped, 0)
    assert.equal(report.ws.deliveryRate, 1)
    assert.ok(Number.isFinite(report.ws.receiveMs.p95))

    assert.equal(report.browser.targetProbes, 2)
    assert.equal(report.browser.connectedProbes, 2)
    assert.equal(report.browser.wsDrops, 0)
    assert.equal(report.browser.pageErrors, 0)
    assert.equal(report.browser.expectedDeliveries, 6)
    assert.equal(report.browser.delivered, 6)
    assert.equal(report.browser.dropped, 0)
    assert.equal(report.browser.deliveryRate, 1)
    assert.ok(Number.isFinite(report.browser.visibleMs.p50))
    assert.ok(Number.isFinite(report.browser.nextFrameMs.p95))
    assert.ok(Number.isFinite(report.browser.wsReceiveMs.p95))
    assert.equal(closedContexts.length, 2)
    assert.equal(closedBrowser, 1)

    const summaryMd = await readFile(`${outDir}/summary.md`, 'utf8')
    assert.ok(summaryMd.includes('Staging Load Test: `channel-broadcast-300`'))
    assert.ok(summaryMd.includes('HTTP Send ACK (success)'))
    assert.ok(summaryMd.includes('Browser DOM Visible (2 probes)'))

    for (const file of ['metadata.json', 'summary.json', 'summary.md', 'messages.jsonl']) {
      const text = await readFile(`${outDir}/${file}`, 'utf8')
      assert.ok(!text.includes(password), `${file} leaked password`)
      assert.ok(!text.includes('secret-session-'), `${file} leaked session cookie`)
      assert.ok(!text.includes('secret-ws-token-'), `${file} leaked WS token`)
      assert.ok(!text.includes('secret-invite-token-'), `${file} leaked invite token`)
    }
  } finally {
    await mock.close()
    await rm(outDir, { recursive: true, force: true })
  }
})

test('closes WS subscribers cleanly if browser probe launch fails', async t => {
  const mock = await startMockStagingServer()
  const outDir = await mkdtemp(join(os.tmpdir(), 'loadtest-browser-fail-'))
  t.mock.method(chromium, 'launch', async () => { throw new Error('simulated browser launch failure') })
  try {
    await assert.rejects(
      runLoadtest({
        scenario: 'channel-broadcast-300',
        baseUrl: mock.baseUrl,
        password: 'loadtest-password-789',
        users: 3,
        durationSec: 1,
        ratePerSec: 1,
        browserProbes: 1,
        seedIfMissing: true,
        outDir,
      }),
      /simulated browser launch failure/,
    )
  } finally {
    await mock.close()
    await rm(outDir, { recursive: true, force: true })
  }
})

test('fast HTTP failures stay out of success ACK percentiles and WS subscriber drops are accounted accurately', async () => {
  const mock = await startMockStagingServer({ failSendAtSeq: 1, sendDelayMs: 60, dropSubscriberIndex: 0 })
  const outDir = await mkdtemp(join(os.tmpdir(), 'loadtest-drops-'))
  try {
    const { report } = await runLoadtest({
      scenario: 'channel-broadcast-300',
      baseUrl: mock.baseUrl,
      password: 'loadtest-password-456',
      users: 3,
      durationSec: 1,
      ratePerSec: 4,
      browserProbes: 0,
      drainMs: 600,
      timeoutMs: 5000,
      seedIfMissing: true,
      outDir,
    })

    assert.equal(report.http.attempted, 4)
    assert.equal(report.http.succeeded, 3)
    assert.equal(report.http.failed, 1)
    assert.equal(report.http.statusCounts['429'], 1)
    assert.equal(report.http.errorCounts['rate-limited'], 1)
    assert.ok(report.http.ackMs.min >= 45, `expected success ack min >= 45ms, got ${report.http.ackMs.min}`)
    assert.equal(report.http.failedAckMs.n, 1)

    assert.equal(report.ws.connectedSubscribers, 3)
    assert.equal(report.ws.unexpectedDrops, 1)
    assert.equal(report.ws.expectedDeliveries, 9)
    assert.equal(report.ws.delivered, 6)
    assert.equal(report.ws.dropped, 3)
    assert.ok(Math.abs(report.ws.deliveryRate - (6 / 9)) < 1e-6)
  } finally {
    await mock.close()
    await rm(outDir, { recursive: true, force: true })
  }
})

test('static-session auth mode auto-selection, deterministic HMAC token derivation, and Better Auth cookie signing', () => {
  assert.equal(DEFAULT_LOADTEST_EMAIL_DOMAIN, 'staging.alook.invalid')

  assert.equal(resolveAuthMode({}, {}), 'email-password')
  assert.throws(() => resolveAuthMode({ authMode: 'static-session' }, {}), /LOADTEST_SESSION_SEED/)
  assert.throws(
    () => resolveAuthMode({ authMode: 'static-session' }, { LOADTEST_SESSION_SEED: 'seed-only' }),
    /STAGING_BETTER_AUTH_SECRET/,
  )

  const staticEnv = {
    LOADTEST_SESSION_SEED: 'test-session-seed-value',
    STAGING_BETTER_AUTH_SECRET: 'test-better-auth-secret',
  }
  assert.equal(resolveAuthMode({}, staticEnv), 'static-session')
  assert.equal(resolveAuthMode({ authMode: 'email-password' }, staticEnv), 'email-password')

  const token0 = deriveStaticSessionToken('my-seed', 0)
  const expected0 = createHmac('sha256', 'my-seed').update('alook-staging-loadtest-session:0').digest('hex')
  assert.equal(token0, expected0)
  assert.match(token0, /^[0-9a-f]{64}$/)
  assert.notEqual(token0, deriveStaticSessionToken('my-seed', 1))

  const secret = 'better-auth-test-secret-xyz'
  const expectedSig = createHmac('sha256', secret).update(token0).digest('base64')
  assert.equal(
    signBetterAuthSessionCookie(token0, secret, 'https://staging.alook.ai'),
    `__Secure-better-auth.session_token=${encodeURIComponent(`${token0}.${expectedSig}`)}`,
  )
  assert.equal(
    signBetterAuthSessionCookie(token0, secret, 'http://127.0.0.1:3000'),
    `better-auth.session_token=${encodeURIComponent(`${token0}.${expectedSig}`)}`,
  )
})

test('seedStaticD1ViaWrangler enforces alook-app-staging guard, executes valid idempotent SQL, and cleans up temp file', async () => {
  const sessionSeed = 'static-seed-sqlite-check'
  const betterAuthSecret = 'static-secret-sqlite-check'
  const accounts = buildStaticSessionAccounts({
    baseUrl: 'https://staging.alook.ai',
    users: 25,
    sessionSeed,
    betterAuthSecret,
  })
  assert.equal(accounts.length, 25)
  assert.equal(new Set(accounts.map(a => a.discriminator)).size, 25)
  assert.equal(new Set(accounts.map(a => a.token)).size, 25)

  // Refuses any non-staging D1 database name before spawning wrangler
  let wranglerCalled = false
  await assert.rejects(
    seedStaticD1ViaWrangler({
      accounts,
      d1DatabaseName: 'alook-app',
      executeWrangler: async () => { wranglerCalled = true },
    }),
    /Refusing D1 database "alook-app"; --seed-d1 only allows "alook-app-staging"/,
  )
  assert.equal(wranglerCalled, false)

  // Executes generated SQL twice against real SQLite to prove syntax + idempotency
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE "user" (
      "id" TEXT PRIMARY KEY,
      "name" TEXT NOT NULL,
      "email" TEXT UNIQUE NOT NULL,
      "emailVerified" INTEGER,
      "avatarVersion" INTEGER NOT NULL DEFAULT 0,
      "createdAt" TEXT NOT NULL,
      "updatedAt" TEXT NOT NULL,
      "isBot" INTEGER NOT NULL DEFAULT 0,
      "deletedAt" TEXT,
      "discriminator" TEXT NOT NULL DEFAULT '0000'
    );
    CREATE TABLE "session" (
      "id" TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE,
      "token" TEXT UNIQUE NOT NULL,
      "expiresAt" TEXT NOT NULL,
      "createdAt" TEXT NOT NULL,
      "updatedAt" TEXT NOT NULL
    );
  `)

  let capturedArgs = null
  let capturedSqlPath = null
  const result = await seedStaticD1ViaWrangler({
    accounts,
    wranglerConfig: '../web/wrangler.toml',
    executeWrangler: async ({ args, sqlPath, sql }) => {
      capturedArgs = args
      capturedSqlPath = sqlPath
      db.exec(sql)
      // Re-run to verify idempotent ON CONFLICT upserts
      db.exec(buildStaticD1SeedSql(accounts))
    },
  })

  assert.equal(result.databaseName, EXPECTED_STAGING_D1_NAME)
  assert.equal(result.expiresAt, STATIC_SESSION_EXPIRES_AT)
  assert.deepEqual(capturedArgs.slice(0, 5), ['d1', 'execute', 'alook-app-staging', '--remote', '--yes'])
  assert.ok(capturedArgs.includes('--config') && capturedArgs.includes('../web/wrangler.toml'))
  assert.ok(capturedArgs.includes('--env') && capturedArgs.includes('staging'))

  // Temp SQL file is deleted in finally
  await assert.rejects(access(capturedSqlPath))

  const userRows = db.prepare('SELECT id, email, emailVerified, discriminator FROM "user" ORDER BY id').all()
  const sessionRows = db.prepare('SELECT id, userId, token, expiresAt FROM "session" ORDER BY id').all()
  assert.equal(userRows.length, 25)
  assert.equal(sessionRows.length, 25)
  assert.equal(userRows[0].id, 'lt_u_0001')
  assert.equal(userRows[0].email, 'loadtest-0001@staging.alook.invalid')
  assert.equal(userRows[0].emailVerified, 1)
  assert.equal(sessionRows[0].id, 'lt_s_0001')
  assert.equal(sessionRows[0].token, deriveStaticSessionToken(sessionSeed, 0))
  assert.equal(sessionRows[0].expiresAt, '2036-01-01T00:00:00.000Z')
  db.close()
})

test('static-session end-to-end seedLoadtest --seed-d1 + runLoadtest verifies /api/auth/get-session and keeps secrets out of artifacts', async () => {
  const sessionSeed = 'secret-session-seed-never-log'
  const betterAuthSecret = 'secret-better-auth-key-never-log'
  const d1Users = new Map()
  const d1Sessions = new Map()
  const mockApp = await startMockStagingServer({
    d1BetterAuthSecret: betterAuthSecret,
    d1Users,
    d1Sessions,
  })
  const outDir = await mkdtemp(join(os.tmpdir(), 'loadtest-static-e2e-'))
  try {
    const seeded = await seedLoadtest({
      baseUrl: mockApp.baseUrl,
      authMode: 'static-session',
      seedD1: true,
      sessionSeed,
      stagingBetterAuthSecret: betterAuthSecret,
      users: 4,
      executeWrangler: async () => {
        for (const account of buildStaticSessionAccounts({
          baseUrl: mockApp.baseUrl,
          users: 4,
          sessionSeed,
          betterAuthSecret,
        })) {
          d1Users.set(account.userId, { id: account.userId, name: account.name, email: account.email })
          d1Sessions.set(account.token, { id: account.sessionId, userId: account.userId, token: account.token, expiresAt: STATIC_SESSION_EXPIRES_AT })
        }
      },
    })
    assert.equal(seeded.authMode, 'static-session')
    assert.equal(seeded.seededD1, true)
    assert.equal(seeded.verifiedVisibleMembers, 4)

    // Wrong auth secret fails fast at /api/auth/get-session
    await assert.rejects(
      runLoadtest({
        scenario: 'channel-broadcast-300',
        authMode: 'static-session',
        baseUrl: mockApp.baseUrl,
        sessionSeed,
        stagingBetterAuthSecret: 'wrong-better-auth-secret',
        users: 4,
        durationSec: 1,
        ratePerSec: 1,
        browserProbes: 0,
        outDir: join(outDir, 'bad-secret'),
      }),
      /\/api\/auth\/get-session/,
    )

    const { report } = await runLoadtest({
      scenario: 'channel-broadcast-300',
      authMode: 'static-session',
      baseUrl: mockApp.baseUrl,
      sessionSeed,
      stagingBetterAuthSecret: betterAuthSecret,
      users: 4,
      durationSec: 1,
      ratePerSec: 2,
      browserProbes: 0,
      drainMs: 1000,
      outDir: join(outDir, 'run'),
    })

    assert.equal(report.config.authMode, 'static-session')
    assert.equal(report.http.succeeded, 2)
    assert.equal(report.ws.connectedSubscribers, 4)
    assert.equal(report.ws.delivered, 8)
    assert.equal(report.ws.deliveryRate, 1)

    const derivedToken0 = deriveStaticSessionToken(sessionSeed, 0)
    for (const file of ['metadata.json', 'summary.json', 'summary.md', 'messages.jsonl']) {
      const text = await readFile(join(outDir, 'run', file), 'utf8')
      assert.ok(!text.includes(sessionSeed), `${file} leaked LOADTEST_SESSION_SEED`)
      assert.ok(!text.includes(betterAuthSecret), `${file} leaked STAGING_BETTER_AUTH_SECRET`)
      assert.ok(!text.includes(derivedToken0), `${file} leaked derived session token`)
      assert.ok(!text.includes('session_token='), `${file} leaked cookie`)
    }
  } finally {
    await mockApp.close()
    await rm(outDir, { recursive: true, force: true })
  }
})

test('channel-broadcast-300 surfaces a sample WS error when zero subscribers connect', async () => {
  const mockApp = await startMockStagingServer({ rejectWsAuth: 'Unsupported community contract' })
  const outDir = await mkdtemp(join(os.tmpdir(), 'alook-loadtest-ws-fail-'))
  try {
    await seedLoadtest({
      baseUrl: mockApp.baseUrl,
      password: 'Password123!',
      users: 3,
      concurrency: 3,
    })
    await assert.rejects(
      runLoadtest({
        scenario: 'channel-broadcast-300',
        baseUrl: mockApp.baseUrl,
        password: 'Password123!',
        users: 3,
        durationSec: 1,
        ratePerSec: 1,
        browserProbes: 0,
        timeoutMs: 2000,
        outDir: join(outDir, 'run'),
      }),
      new RegExp(`Zero WS subscribers connected \\(0/3\\): WS auth\\.error: Unsupported community contract \\(server communityContract=${COMMUNITY_CONTRACT_VERSION}\\)`),
    )
  } finally {
    await mockApp.close()
    await rm(outDir, { recursive: true, force: true })
  }
})

function assertNoNaNDeep(value, path = 'root') {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `Expected finite number at ${path}, got ${value}`)
    return
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) assertNoNaNDeep(value[i], `${path}[${i}]`)
    return
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      assertNoNaNDeep(nested, `${path}.${key}`)
    }
  }
}

test('parseServerTiming handles valid, quoted, malformed, absent headers and redacts sensitive descriptions', () => {
  assert.equal(parseServerTiming(null), null)
  assert.equal(parseServerTiming(undefined), null)
  assert.equal(parseServerTiming('   '), null)
  assert.equal(parseServerTiming('not valid metric;dur=5'), null)

  const parsed = parseServerTiming(
    'auth;dur=1.5;desc="ok", d1;dur=12.4;desc="select, insert; \\"fast\\" queries=3", ws_do;dur=4.25, total;dur=19.15',
  )
  assert.ok(parsed)
  assert.equal(parsed.authMs, 1.5)
  assert.equal(parsed.d1Ms, 12.4)
  assert.equal(parsed.d1Queries, 3)
  assert.equal(parsed.d1MaxMs, null)
  assert.equal(parsed.d1MaxDesc, null)
  assert.equal(parsed.wsDoMs, 4.25)
  assert.equal(parsed.totalMs, 19.15)
  assert.equal(parsed.metrics.d1.desc, 'select, insert; "fast" queries=3')
  assertNoNaNDeep(parsed)

  // Track 3/3 exact Server-Timing wire format (n=<count>, d1_max, ws_do desc="n=...")
  const track3 = parseServerTiming(
    'total;dur=19.8, auth;dur=1.4, d1;dur=11.2;desc="n=4", d1_max;dur=6.8;desc="SELECT messages", ws_do;dur=4.5;desc="n=2"',
  )
  assert.ok(track3)
  assert.equal(track3.totalMs, 19.8)
  assert.equal(track3.authMs, 1.4)
  assert.equal(track3.d1Ms, 11.2)
  assert.equal(track3.d1Queries, 4)
  assert.equal(track3.d1MaxMs, 6.8)
  assert.equal(track3.d1MaxDesc, 'SELECT messages')
  assert.equal(track3.wsDoMs, 4.5)
  assert.equal(track3.metrics.ws_do.desc, 'n=2')
  assertNoNaNDeep(track3)

  // Word-boundary negative checks for extractD1QueryCount (must not false-match token=/version=/fn=/n=12abc)
  assert.equal(parseServerTiming('d1;dur=5;desc="token=999"').d1Queries, null)
  assert.equal(parseServerTiming('d1;dur=5;desc="version=2 fn=7 n=12abc"').d1Queries, null)
  assert.equal(parseServerTiming('d1;dur=5;desc="n=0"').d1Queries, 0)

  // Prototype-pollution guard (Object.create(null) for parsed metric map)
  const protoParsed = parseServerTiming('__proto__;dur=5;desc="proto-test", constructor;dur=6, toString;dur=7')
  assert.ok(protoParsed)
  assert.equal(Object.getPrototypeOf(protoParsed.metrics), null)
  assert.equal(protoParsed.metrics.__proto__.durMs, 5)
  assert.equal(protoParsed.metrics.constructor.durMs, 6)
  assert.equal(protoParsed.metrics.tostring.durMs, 7)
  assert.equal(({}).durMs, undefined)

  const malformed = parseServerTiming(
    'auth;dur=NaN, d1;dur=Infinity;desc="2 queries", ws_do;dur=-4, total;dur=12ms, cache;desc="hit", ok_stage;dur=3.5',
  )
  assert.ok(malformed)
  assert.equal(malformed.authMs, null)
  assert.equal(malformed.d1Ms, null)
  assert.equal(malformed.d1Queries, 2)
  assert.equal(malformed.wsDoMs, null)
  assert.equal(malformed.totalMs, null)
  assert.equal(malformed.metrics.ok_stage.durMs, 3.5)
  assert.equal(malformed.metrics.cache.durMs, null)
  assertNoNaNDeep(malformed)

  const leaky = parseServerTiming(
    'auth;dur=2.0;desc="Bearer eyJhbGciOiJIUzI1NiJ9.eyJ1c2VyIjoiYSJ9.sig12345678 cookie=better-auth.session_token=secret-abc", d1;dur=6.0;desc="n=4 token=top-secret", d1_max;dur=4.2;desc="SELECT messages secret=d1-max-secret"',
  )
  assert.ok(leaky)
  assert.equal(leaky.d1Queries, 4)
  assert.equal(leaky.d1MaxMs, 4.2)
  const leakyJson = JSON.stringify(leaky)
  assert.ok(!leakyJson.includes('secret-abc'))
  assert.ok(!leakyJson.includes('top-secret'))
  assert.ok(!leakyJson.includes('d1-max-secret'))
  assert.ok(!leakyJson.includes('sig12345678'))

  assert.equal(
    sanitizeUrl('https://alice:supersecret@staging.alook.ai/assets/app.js?token=abc&sig=xyz#section'),
    'https://staging.alook.ai/assets/app.js',
  )
  assert.equal(
    sanitizeUrl('webpack:///src/chat.ts?secret=123#L42'),
    'webpack:///src/chat.ts',
  )
  const cleanedError = sanitizeError('failed https://u:p@staging.alook.ai/api?token=rawtok Bearer secret-bearer-value cookie=session=abc')
  assert.ok(!cleanedError.includes('rawtok'))
  assert.ok(!cleanedError.includes('secret-bearer-value'))
  assert.ok(!cleanedError.includes('u:p@'))
})

test('stage waterfall preserves signed negative ackToFirstWsMs, computes WS spread and browser render stages, and handles absent Server-Timing', () => {
  const messages = [
    {
      seq: 0,
      elapsedSec: 0.5,
      ok: true,
      messageId: 'm0',
      status: 201,
      error: null,
      ackMs: 40,
      serverTiming: parseServerTiming('auth;dur=2, d1;dur=10;desc="n=3", d1_max;dur=6.5;desc="SELECT messages", ws_do;dur=5;desc="n=2", total;dur=25'),
      ws: {
        delivered: 3,
        dropped: 0,
        duplicates: 0,
        late: 0,
        latenciesMs: [15, 25, 45],
        receiveMs: { n: 3, p50: 25, p95: 45, p99: 45, min: 15, max: 45 },
      },
      browser: {
        delivered: 1,
        dropped: 0,
        visibleLatenciesMs: [35],
        nextFrameLatenciesMs: [43],
        wsLatenciesMs: [20],
        wsToDomLatenciesMs: [15],
        domToNextFrameLatenciesMs: [8],
      },
    },
    {
      seq: 1,
      elapsedSec: 1.5,
      ok: true,
      messageId: 'm1',
      status: 201,
      error: null,
      ackMs: 20,
      serverTiming: parseServerTiming('auth;dur=1, d1;dur=8;desc="n=2", d1_max;dur=4.2;desc="batch(2)", ws_do;dur=4;desc="n=1", total;dur=25'),
      ws: {
        delivered: 3,
        dropped: 0,
        duplicates: 0,
        late: 0,
        latenciesMs: [30, 35, 50],
        receiveMs: { n: 3, p50: 35, p95: 50, p99: 50, min: 30, max: 50 },
      },
      browser: {
        delivered: 1,
        dropped: 0,
        visibleLatenciesMs: [55],
        nextFrameLatenciesMs: [60],
        wsLatenciesMs: [32],
        wsToDomLatenciesMs: [23],
        domToNextFrameLatenciesMs: [5],
      },
    },
  ]

  const stages = computeStageWaterfall(messages)
  assertNoNaNDeep(stages)

  // Message 0: wsMinMs(15) - ackMs(40) = -25 (WS beat HTTP ACK); Message 1: 30 - 20 = +10
  assert.equal(stages.ackToFirstWsMs.min, -25)
  assert.equal(stages.ackToFirstWsMs.max, 10)
  assert.equal(stages.ackToFirstWsNegativeCount, 1)

  // Network overhead clamped at 0 when serverTotal(25) > ackMs(20), and 15 when 40 - 25 = 15
  assert.equal(stages.serverTiming.presentCount, 2)
  assert.equal(stages.serverTiming.coverage, 1)
  assert.equal(stages.serverTiming.networkOverheadMs.min, 0)
  assert.equal(stages.serverTiming.networkOverheadMs.max, 15)
  assert.equal(stages.serverTiming.d1Queries.min, 2)
  assert.equal(stages.serverTiming.d1Queries.max, 3)
  assert.equal(stages.serverTiming.d1MaxMs.min, 4.2)
  assert.equal(stages.serverTiming.d1MaxMs.max, 6.5)
  assert.equal(stages.serverTiming.d1MaxWorstDesc, 'SELECT messages')

  // WS spread: msg0 (10, 30, 30), msg1 (5, 20, 20)
  assert.equal(stages.wsSpreadP50Ms.min, 5)
  assert.equal(stages.wsSpreadP50Ms.max, 10)
  assert.equal(stages.wsSpreadP95Ms.min, 20)
  assert.equal(stages.wsSpreadP95Ms.max, 30)
  assert.equal(stages.wsSpreadMaxMs.min, 20)
  assert.equal(stages.wsSpreadMaxMs.max, 30)

  // Browser render stages
  assert.equal(stages.browserWsToDomMs.min, 15)
  assert.equal(stages.browserWsToDomMs.max, 23)
  assert.equal(stages.browserDomToNextFrameMs.min, 5)
  assert.equal(stages.browserDomToNextFrameMs.max, 8)

  // Absent Server-Timing produces clean nulls and zero NaN
  const withoutTiming = computeStageWaterfall(messages.map(m => ({ ...m, serverTiming: null })))
  assertNoNaNDeep(withoutTiming)
  assert.equal(withoutTiming.serverTiming.presentCount, 0)
  assert.equal(withoutTiming.serverTiming.coverage, 0)
  assert.equal(withoutTiming.serverTiming.d1Ms.p95, null)
  assert.equal(withoutTiming.serverTiming.d1MaxMs.p95, null)
  assert.equal(withoutTiming.serverTiming.d1MaxWorstDesc, null)
  assert.equal(withoutTiming.serverTiming.wsDoMs.p95, null)
  assert.equal(withoutTiming.serverTiming.networkOverheadMs.p95, null)
})

test('time buckets group across 10s windows (including empty gaps and short runs) and Top-10 outliers cover all anomaly classes', () => {
  const messages = []
  for (let seq = 0; seq < 25; seq++) {
    const elapsedSec = seq < 10 ? seq * 0.9 : 20 + (seq - 10) * 0.5
    const base = {
      seq,
      elapsedSec,
      ok: true,
      messageId: `m_${seq}`,
      status: 201,
      error: null,
      ackMs: 20 + (seq % 5),
      serverTiming: parseServerTiming(`auth;dur=1, d1;dur=${5 + (seq % 3)};desc="queries=2", ws_do;dur=3, total;dur=12`),
      ws: {
        delivered: 3,
        dropped: 0,
        duplicates: 0,
        late: 0,
        latenciesMs: [25, 28, 32],
        receiveMs: { n: 3, p50: 28, p95: 32, p99: 32, min: 25, max: 32 },
      },
      browser: {
        delivered: 1,
        dropped: 0,
        visibleLatenciesMs: [40],
        nextFrameLatenciesMs: [45],
        wsLatenciesMs: [30],
        wsToDomLatenciesMs: [10],
        domToNextFrameLatenciesMs: [5],
      },
    }
    messages.push(base)
  }

  // Inject distinct outliers across each anomaly class:
  // 1) HTTP error
  messages[2] = {
    ...messages[2],
    ok: false,
    messageId: null,
    status: 429,
    error: 'rate-limited',
    ackMs: 5,
    serverTiming: null,
    ws: { delivered: 0, dropped: 0, duplicates: 0, late: 0, latenciesMs: [], receiveMs: { n: 0, p50: null, p95: null, p99: null, min: null, max: null } },
    browser: { delivered: 0, dropped: 0, visibleLatenciesMs: [], nextFrameLatenciesMs: [], wsLatenciesMs: [], wsToDomLatenciesMs: [], domToNextFrameLatenciesMs: [] },
  }
  // 2) Worst HTTP ACK spike
  messages[7].ackMs = 420
  messages[7].serverTiming = parseServerTiming('auth;dur=2, d1;dur=350;desc="n=9", d1_max;dur=190.5;desc="batch(3)", ws_do;dur=10;desc="n=2", total;dur=370')
  // 3) Worst WS fan-out spread spike
  messages[14].ws = {
    delivered: 3,
    dropped: 0,
    duplicates: 0,
    late: 0,
    latenciesMs: [22, 95, 310],
    receiveMs: { n: 3, p50: 95, p95: 310, p99: 310, min: 22, max: 310 },
  }
  // 4) Worst browser render delta
  messages[18].browser.wsToDomLatenciesMs = [180]
  messages[18].browser.domToNextFrameLatenciesMs = [45]
  // 5) WS delivery drop
  messages[21].ws.dropped = 2

  const buckets = computeTimeBuckets(messages, { bucketSec: 10 })
  assertNoNaNDeep(buckets)
  assert.equal(buckets.length, 3)
  assert.equal(buckets[0].label, '0–10s')
  assert.equal(buckets[0].attempted, 10)
  assert.equal(buckets[0].succeeded, 9)
  assert.equal(buckets[0].failed, 1)
  assert.equal(buckets[0].httpAckP95Ms, 420)
  assert.equal(buckets[0].serverTimingD1P95Ms, 350)
  // Empty middle gap bucket 10-20s
  assert.equal(buckets[1].label, '10–20s')
  assert.equal(buckets[1].attempted, 0)
  assert.equal(buckets[1].httpAckP95Ms, null)
  assert.equal(buckets[1].serverTimingD1P95Ms, null)
  assert.equal(buckets[2].label, '20–30s')
  assert.equal(buckets[2].attempted, 15)
  assert.equal(buckets[2].wsSpreadP95Ms, 288)

  // Short 1s run produces a single 0-10s bucket
  const shortBuckets = computeTimeBuckets([messages[0]], { bucketSec: 10 })
  assert.equal(shortBuckets.length, 1)
  assert.equal(shortBuckets[0].label, '0–10s')

  const outliers = computeOutliers(messages, { limit: 10 })
  assertNoNaNDeep(outliers)
  assert.equal(outliers.length, 10)
  const seqSet = new Set(outliers.map(item => item.seq))
  assert.equal(seqSet.size, 10, 'outliers must be deduplicated by seq')
  for (const requiredSeq of [2, 7, 14, 18, 21]) {
    assert.ok(seqSet.has(requiredSeq), `expected outlier seq ${requiredSeq} in Top-10`)
  }
  assert.ok(outliers.find(o => o.seq === 2).reasons.includes('http-error'))
  assert.ok(outliers.find(o => o.seq === 7).reasons.includes('http-ack'))
  assert.ok(outliers.find(o => o.seq === 14).reasons.includes('ws-fanout'))
  assert.ok(outliers.find(o => o.seq === 18).reasons.includes('browser-render'))
  assert.ok(outliers.find(o => o.seq === 21).reasons.includes('ws-drop'))
  assert.deepEqual(outliers.find(o => o.seq === 7).serverTiming, {
    authMs: 2,
    d1Ms: 350,
    d1Queries: 9,
    d1MaxMs: 190.5,
    d1MaxDesc: 'batch(3)',
    wsDoMs: 10,
    totalMs: 370,
  })
})

test('LoAF phase split guards renderStart === 0 and styleAndLayoutStart === 0, bounds top scripts, and summarizes CDP/DOM progressions', () => {
  // 1) renderStart === 0 (non-rendering long task) must NEVER yield bogus huge/negative render durations
  const nonRender = computeLoafPhaseSplit({
    startTime: 12000,
    duration: 95,
    renderStart: 0,
    styleAndLayoutStart: 0,
  })
  assert.equal(nonRender.valid, true)
  assert.equal(nonRender.hasRenderPhase, false)
  assert.equal(nonRender.workBeforeRenderMs, 95)
  assert.equal(nonRender.preLayoutRenderMs, 0)
  assert.equal(nonRender.styleAndLayoutMs, 0)
  assert.equal(nonRender.renderTotalMs, 0)

  // 2) renderStart > 0 with styleAndLayoutStart === 0 must keep styleAndLayoutMs === 0
  const noLayout = computeLoafPhaseSplit({
    startTime: 5000,
    duration: 80,
    renderStart: 5050,
    styleAndLayoutStart: 0,
  })
  assert.equal(noLayout.valid, true)
  assert.equal(noLayout.hasRenderPhase, true)
  assert.equal(noLayout.workBeforeRenderMs, 50)
  assert.equal(noLayout.preLayoutRenderMs, 30)
  assert.equal(noLayout.styleAndLayoutMs, 0)
  assert.equal(noLayout.renderTotalMs, 30)

  // 3) Full phase split
  const full = computeLoafPhaseSplit({
    startTime: 1000,
    duration: 100,
    renderStart: 1060,
    styleAndLayoutStart: 1075,
  })
  assert.equal(full.valid, true)
  assert.equal(full.workBeforeRenderMs, 60)
  assert.equal(full.preLayoutRenderMs, 15)
  assert.equal(full.styleAndLayoutMs, 25)
  assert.equal(full.renderTotalMs, 40)

  // 4) Out-of-range timestamps clamped safely
  const outOfRange = computeLoafPhaseSplit({
    startTime: 1000,
    duration: 60,
    renderStart: 500,
    styleAndLayoutStart: 99999,
  })
  assert.equal(outOfRange.valid, true)
  assert.equal(outOfRange.hasRenderPhase, false)
  assert.equal(outOfRange.workBeforeRenderMs, 60)
  assert.equal(outOfRange.styleAndLayoutMs, 0)

  const scripts = Array.from({ length: 15 }, (_, idx) => ({
    invoker: idx === 0 ? 'event-listener Bearer super-secret-jwt' : `timer-${idx}`,
    sourceURL: `https://user:pass@staging.alook.ai/chunks/chunk-${idx}.js?token=secret-${idx}#line10`,
    sourceFunctionName: `handler_${idx}`,
    duration: 10 + idx * 5,
    forcedStyleAndLayoutDuration: idx,
  }))
  const loaf = summarizeLoafEntries([
    { startTime: 12000, duration: 95, blockingDuration: 45, renderStart: 0, styleAndLayoutStart: 0, scripts: scripts.slice(0, 8) },
    { startTime: 13000, duration: 110, blockingDuration: 60, renderStart: 13070, styleAndLayoutStart: 13090, scripts: scripts.slice(8) },
  ], { supported: true, topScriptsLimit: 10, probeIndex: 0 })

  assertNoNaNDeep(loaf)
  assert.equal(loaf.count, 2)
  assert.equal(loaf.maxDurationMs, 110)
  assert.equal(loaf.totalBlockingDurationMs, 105)
  assert.equal(loaf.phaseSplitMs.renderPhaseCount, 1)
  assert.equal(loaf.phaseSplitMs.noRenderPhaseCount, 1)
  assert.equal(loaf.phaseSplitMs.workBeforeRenderMs, 165)
  assert.equal(loaf.phaseSplitMs.preLayoutRenderMs, 20)
  assert.equal(loaf.phaseSplitMs.styleAndLayoutMs, 20)
  assert.equal(loaf.topScripts.length, 10)
  assert.equal(loaf.topScripts[0].duration, 80)
  assert.equal(loaf.topScripts[0].sourceURL, 'https://staging.alook.ai/chunks/chunk-14.js')
  assert.ok(!JSON.stringify(loaf).includes('secret-'))
  assert.ok(!JSON.stringify(loaf).includes('user:pass'))

  const browserAttr = summarizeBrowserAttribution([
    {
      probe: 0,
      loaf,
      snapshots: [
        {
          probe: 0,
          phase: 'start',
          elapsedSec: 0,
          cdpAvailable: true,
          jsHeapUsedMb: 40,
          domNodes: 500,
          cdpNodes: 550,
          jsEventListeners: 120,
          regions: { ServerRail: 40, ChannelSidebar: 80, MessageList: 200, Composer: 30, overlaysPortals: 5, svg: 25 },
        },
        {
          probe: 0,
          phase: 'tick',
          elapsedSec: 15,
          cdpAvailable: true,
          jsHeapUsedMb: 58,
          domNodes: 720,
          cdpNodes: 790,
          jsEventListeners: 150,
          regions: { ServerRail: 40, ChannelSidebar: 80, MessageList: 420, Composer: 30, overlaysPortals: 15, svg: 30 },
        },
        {
          probe: 0,
          phase: 'end',
          elapsedSec: 30,
          cdpAvailable: true,
          jsHeapUsedMb: 52,
          domNodes: 680,
          cdpNodes: 740,
          jsEventListeners: 135,
          regions: { ServerRail: 40, ChannelSidebar: 80, MessageList: 380, Composer: 30, overlaysPortals: 5, svg: 28 },
        },
      ],
    },
  ])
  assertNoNaNDeep(browserAttr)
  assert.deepEqual(browserAttr.resources.jsHeapUsedMb, { initial: 40, peak: 58, final: 52, delta: 12 })
  assert.deepEqual(browserAttr.resources.domNodes, { initial: 500, peak: 720, final: 680, delta: 180 })
  assert.deepEqual(browserAttr.resources.cdpNodes, { initial: 550, peak: 790, final: 740, delta: 190 })
  assert.deepEqual(browserAttr.resources.jsEventListeners, { initial: 120, peak: 150, final: 135, delta: 15 })
  assert.deepEqual(browserAttr.resources.regions.MessageList, { initial: 200, peak: 420, final: 380, delta: 180 })
  assert.deepEqual(browserAttr.resources.regions.overlaysPortals, { initial: 5, peak: 15, final: 5, delta: 0 })
})

test('runLoadtest integrates Server-Timing, CDP/DOM/LoAF browser attribution, additive CLI flags, Markdown rendering, and try/finally cleanup', async t => {
  assert.deepEqual(
    parseLoadtestFlags(['--bucket-sec=5', '--snapshot-interval-sec', '2', '--users', '10'], LOAD_FLAG_SPEC),
    { bucketSec: 5, snapshotIntervalSec: 2, users: 10 },
  )

  const mock = await startMockStagingServer({
    serverTimingForSend: seq => `total;dur=${12 + seq * 2}, auth;dur=1.2, d1;dur=${6 + seq * 2};desc="n=3 token=hidden-desc-secret", d1_max;dur=${3.5 + seq};desc="SELECT messages", ws_do;dur=3.5;desc="n=2"`,
  })
  const outDir = await mkdtemp(join(os.tmpdir(), 'loadtest-attribution-e2e-'))
  const password = 'super-secret-attribution-pass'
  let cdpDetached = 0
  let probeStopped = 0
  let snapshotTickCount = 0

  t.mock.method(chromium, 'launch', async () => ({
    version: () => 'fixture-chromium-attr',
    async close() {},
    async newContext() {
      const cookies = []
      const pendingDom = []
      let wsSocket = null
      const pageHandlers = new Map()
      const emitPage = (event, arg) => {
        for (const fn of pageHandlers.get(event) ?? []) fn(arg)
      }
      return {
        async addCookies(list) { cookies.push(...list) },
        async newCDPSession() {
          return {
            async send(method) {
              if (method === 'Performance.getMetrics') {
                snapshotTickCount++
                return {
                  metrics: [
                    { name: 'JSHeapUsedSize', value: (32 + snapshotTickCount * 2) * 1024 * 1024 },
                    { name: 'Nodes', value: 400 + snapshotTickCount * 25 },
                    { name: 'JSEventListeners', value: 80 + snapshotTickCount * 5 },
                  ],
                }
              }
              return {}
            },
            async detach() { cdpDetached++ },
          }
        },
        async close() {
          if (wsSocket) wsSocket.close()
        },
        async newPage() {
          return {
            on(event, fn) {
              const list = pageHandlers.get(event) ?? []
              list.push(fn)
              pageHandlers.set(event, list)
            },
            locator() {
              return {
                async waitFor() {},
                async isVisible() { return false },
                async click() {},
              }
            },
            async goto(targetUrl) {
              const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ')
              const tokenRes = await fetch(new URL('/api/ws/token', targetUrl), { headers: { Cookie: cookieHeader } })
              const auth = await tokenRes.json()
              const wsUrl = new URL('/api/ws/user', targetUrl)
              wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:'
              wsUrl.searchParams.set('userId', auth.userId)
              const wsHandlers = new Map()
              const emitWs = (event, arg) => {
                for (const fn of wsHandlers.get(event) ?? []) fn(arg)
              }
              emitPage('websocket', {
                on(event, fn) {
                  const list = wsHandlers.get(event) ?? []
                  list.push(fn)
                  wsHandlers.set(event, list)
                },
              })
              wsSocket = new WebSocket(wsUrl)
              wsSocket.addEventListener('open', () => {
                wsSocket.send(JSON.stringify({ type: 'auth', token: auth.token, communityContract: COMMUNITY_CONTRACT_VERSION }))
              })
              wsSocket.addEventListener('message', event => {
                emitWs('framereceived', { payload: event.data })
                try {
                  const parsed = JSON.parse(event.data)
                  const events = parsed.type === COMMUNITY_WS_EVENT_BATCH_TYPE ? parsed.events : [parsed]
                  for (const item of events) {
                    if (item.type === 'community:message.create') {
                      const match = /lt:[a-f0-9-]+:(\d+):/.exec(item.message.content ?? '')
                      if (match) {
                        const now = performance.timeOrigin + performance.now()
                        pendingDom.push({ seq: Number(match[1]), messageId: item.message.id, visibleMs: now + 4, nextFrameMs: now + 9 })
                      }
                    }
                  }
                } catch {}
              })
              wsSocket.addEventListener('close', () => emitWs('close'))
            },
            async evaluate(fn, arg) {
              const src = typeof fn === 'function' ? fn.toString() : ''
              if (src.includes('performance.timeOrigin + performance.now()') && arg === undefined) {
                return performance.timeOrigin + performance.now()
              }
              if (src.includes('getLoafSummary')) {
                return {
                  supported: true,
                  count: 1,
                  maxDurationMs: 68.5,
                  totalBlockingDurationMs: 18.5,
                  phaseSplitMs: {
                    workBeforeRenderMs: 42.5,
                    preLayoutRenderMs: 10,
                    styleAndLayoutMs: 16,
                    renderTotalMs: 26,
                    renderPhaseCount: 1,
                    noRenderPhaseCount: 0,
                  },
                  topScripts: [
                    {
                      invoker: 'event-listener',
                      sourceURL: 'https://user:secretpass@staging.alook.ai/chunks/msg.js?token=leak-me#frag',
                      sourceFunctionName: 'appendMessage',
                      duration: 41.2,
                      forcedStyleAndLayoutDuration: 6.4,
                    },
                  ],
                }
              }
              if (src.includes('__LOADTEST_PROBE__?.stop')) {
                probeStopped++
                return undefined
              }
              if (src.includes('__LOADTEST_PROBE__') && typeof arg === 'boolean') {
                return pendingDom.splice(0, pendingDom.length)
              }
              if (src.includes('document.getElementsByTagName') && arg && typeof arg === 'object') {
                return {
                  domNodes: 400 + snapshotTickCount * 20,
                  regions: {
                    ServerRail: 35,
                    ChannelSidebar: 70,
                    MessageList: 120 + snapshotTickCount * 20,
                    Composer: 24,
                    overlaysPortals: 4,
                    svg: 18,
                  },
                }
              }
              return undefined
            },
          }
        },
      }
    },
  }))

  try {
    const { report } = await runLoadtest({
      scenario: 'channel-broadcast-300',
      baseUrl: mock.baseUrl,
      password,
      users: 4,
      durationSec: 1,
      ratePerSec: 3,
      browserProbes: 1,
      payloadBytes: 96,
      drainMs: 3000,
      timeoutMs: 15000,
      bucketSec: 10,
      snapshotIntervalSec: 1,
      seedIfMissing: true,
      outDir,
    })

    assertNoNaNDeep(report)
    assert.equal(cdpDetached, 1)
    assert.equal(probeStopped, 1)
    assert.equal(report.attribution.stages.serverTiming.presentCount, 3)
    assert.equal(report.attribution.stages.serverTiming.d1Queries.p50, 3)
    assert.equal(report.attribution.stages.serverTiming.d1MaxMs.max, 5.5)
    assert.equal(report.attribution.stages.serverTiming.d1MaxWorstDesc, 'SELECT messages')
    assert.ok(Number.isFinite(report.attribution.stages.wsSpreadP95Ms.p95))
    assert.ok(Number.isFinite(report.attribution.stages.browserWsToDomMs.p50))
    assert.ok(Number.isFinite(report.attribution.stages.browserDomToNextFrameMs.p50))
    assert.equal(report.attribution.timeBuckets.length, 1)
    assert.equal(report.attribution.outliers.length, 3)
    assert.equal(report.browser.attribution.loaf.count, 1)
    assert.equal(report.browser.attribution.loaf.topScripts[0].sourceURL, 'https://staging.alook.ai/chunks/msg.js')
    assert.equal(report.browser.attribution.resources.cdpAvailableProbes, 1)
    assert.ok(report.browser.attribution.resources.snapshotCount >= 2)
    assert.ok(report.browser.attribution.resources.regions.MessageList.delta > 0)

    const summaryMd = await readFile(`${outDir}/summary.md`, 'utf8')
    assert.ok(summaryMd.includes('## Stage Waterfall Attribution (ms)'))
    assert.ok(summaryMd.includes('| Server-Timing: d1_max |'))
    assert.ok(summaryMd.includes('Slowest D1 operation (`d1_max`): `SELECT messages`'))
    assert.ok(summaryMd.includes('d1_max=5.5(SELECT messages)'))
    assert.ok(summaryMd.includes('## Time-Bucketed Trend (10s buckets)'))
    assert.ok(summaryMd.includes('## Top-10 Outlier / Spike Messages'))
    assert.ok(summaryMd.includes('## Browser LoAF & Resource Attribution'))
    assert.ok(summaryMd.includes('Region: MessageList'))

    for (const file of ['metadata.json', 'summary.json', 'summary.md', 'messages.jsonl']) {
      const text = await readFile(`${outDir}/${file}`, 'utf8')
      assert.ok(!text.includes(password), `${file} leaked password`)
      assert.ok(!text.includes('hidden-desc-secret'), `${file} leaked Server-Timing desc secret`)
      assert.ok(!text.includes('leak-me'), `${file} leaked LoAF sourceURL query token`)
      assert.ok(!text.includes('secretpass'), `${file} leaked LoAF sourceURL credentials`)
      assert.ok(!text.includes('xxxxxxxxxxxx'), `${file} leaked message payload`)
      assert.ok(!text.includes('NaN'), `${file} contains NaN`)
    }

    // Verify summarizeLoadtest + loadtestMarkdown work cleanly when Server-Timing is absent and browserProbes === 0
    const noBrowserReport = summarizeLoadtest({
      metadata: { ...report, config: { ...report.config, browserProbes: 0 } },
      messages: [
        {
          seq: 0,
          elapsedSec: 0,
          ok: true,
          messageId: 'm0',
          status: 201,
          error: null,
          ackMs: 12,
          serverTiming: null,
          ws: { delivered: 1, dropped: 0, duplicates: 0, late: 0, latenciesMs: [8], receiveMs: { n: 1, p50: 8, p95: 8, p99: 8, min: 8, max: 8 } },
          browser: { delivered: 0, dropped: 0, visibleLatenciesMs: [], nextFrameLatenciesMs: [], wsLatenciesMs: [], wsToDomLatenciesMs: [], domToNextFrameLatenciesMs: [] },
        },
      ],
      wsSummary: { targetSubscribers: 1, connectedSubscribers: 1, connectFailed: 0, unexpectedDrops: 0, protocolErrors: 0 },
      browserSummary: { targetProbes: 0, connectedProbes: 0, connectFailed: 0, wsDrops: 0, pageErrors: 0, consoleErrors: 0, clocks: [] },
    })
    assertNoNaNDeep(noBrowserReport)
    const noBrowserMd = loadtestMarkdown(noBrowserReport)
    assert.ok(noBrowserMd.includes('Server-Timing absent'))
    assert.ok(noBrowserMd.includes('No browser probes connected'))
    assert.ok(!noBrowserMd.includes('NaN'))
  } finally {
    await mock.close()
    await rm(outDir, { recursive: true, force: true })
  }
})

test('loadtestMarkdown escapes backslashes before pipes in table cells so backslash-pipe cannot break Markdown columns', () => {
  const report = summarizeLoadtest({
    metadata: {
      kind: 'staging-loadtest',
      schemaVersion: 1,
      runId: 'md-escape-test',
      startedAt: '2026-12-16T00:00:00.000Z',
      finishedAt: '2026-12-16T00:00:01.000Z',
      elapsedMs: 1000,
      scenario: { id: 'channel-broadcast-300', version: 1, description: 'test' },
      config: {
        authMode: 'static-session',
        baseUrl: 'http://127.0.0.1:3000',
        wsUrl: 'ws://127.0.0.1:3000/api/ws/user',
        serverId: 'srv_1',
        serverName: 'staging-loadtest',
        channelId: 'ch_1',
        channelName: 'loadtest-broadcast',
        users: 2,
        durationSec: 1,
        ratePerSec: 1,
        browserProbes: 1,
        payloadBytes: 64,
        drainMs: 1000,
        timeoutMs: 5000,
        seedIfMissing: false,
        bucketSec: 10,
        snapshotIntervalSec: 15,
      },
      runner: { node: process.version, platform: process.platform, arch: process.arch, cpus: 1, browser: 'fixture' },
      setup: { loginMs: 1, loginSucceeded: 2, loginFailed: 0, wsConnectMs: 1, wsConnected: 1, wsFailed: 0, browserConnectMs: 1, browserConnected: 1, browserFailed: 0 },
    },
    messages: [
      {
        seq: 0,
        elapsedSec: 0.1,
        ok: true,
        messageId: 'm0',
        status: 201,
        error: null,
        ackMs: 25,
        serverTiming: { authMs: 1, d1Ms: 10, d1Queries: 2, d1MaxMs: 6, d1MaxDesc: 'path\\dir|col', wsDoMs: 3, totalMs: 15 },
        ws: { delivered: 1, dropped: 0, duplicates: 0, late: 0, latenciesMs: [20], receiveMs: { n: 1, p50: 20, p95: 20, p99: 20, min: 20, max: 20 } },
        browser: { delivered: 1, dropped: 0, visibleLatenciesMs: [30], nextFrameLatenciesMs: [35], wsLatenciesMs: [22], wsToDomLatenciesMs: [8], domToNextFrameLatenciesMs: [5] },
      },
      {
        seq: 1,
        elapsedSec: 0.5,
        ok: false,
        messageId: null,
        status: 500,
        error: 'err\\|pipe',
        ackMs: 10,
        serverTiming: null,
        ws: { delivered: 0, dropped: 0, duplicates: 0, late: 0, latenciesMs: [], receiveMs: { n: 0, p50: null, p95: null, p99: null, min: null, max: null } },
        browser: { delivered: 0, dropped: 0, visibleLatenciesMs: [], nextFrameLatenciesMs: [], wsLatenciesMs: [], wsToDomLatenciesMs: [], domToNextFrameLatenciesMs: [] },
      },
    ],
    wsSummary: { targetSubscribers: 1, connectedSubscribers: 1, connectFailed: 0, unexpectedDrops: 0, protocolErrors: 0 },
    browserSummary: {
      targetProbes: 1,
      connectedProbes: 1,
      connectFailed: 0,
      wsDrops: 0,
      pageErrors: 0,
      consoleErrors: 0,
      clocks: [],
      attribution: summarizeBrowserAttribution([
        {
          probe: 0,
          loaf: {
            supported: true,
            count: 1,
            maxDurationMs: 60,
            totalBlockingDurationMs: 10,
            phaseSplitMs: { workBeforeRenderMs: 60, preLayoutRenderMs: 0, styleAndLayoutMs: 0, renderTotalMs: 0, renderPhaseCount: 0, noRenderPhaseCount: 1 },
            topScripts: [
              {
                invoker: 'fn\\|invoker',
                sourceURL: 'https://staging.alook.ai/app.js',
                sourceFunctionName: 'run\\task',
                duration: 55,
                forcedStyleAndLayoutDuration: 0,
              },
            ],
          },
          snapshots: [],
        },
      ]),
    },
  })

  const md = loadtestMarkdown(report)
  assert.ok(md.includes('500 (err\\\\\\|pipe)'), `expected escaped backslash+pipe in outlier status cell, got:\n${md}`)
  assert.ok(md.includes('d1_max=6.0(path\\\\dir\\|col)'), `expected escaped backslash and pipe in Server-Timing cell, got:\n${md}`)
  assert.ok(md.includes('| 0 | fn\\\\\\|invoker | run\\\\task | https://staging.alook.ai/app.js |'), `expected escaped backslash+pipe in LoAF table row, got:\n${md}`)
})
