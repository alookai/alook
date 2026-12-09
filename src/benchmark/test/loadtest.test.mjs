import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { assertAllowedLoadtestTarget } from '../src/loadtest/auth.mjs'
import { parseLoadtestFlags, LOAD_FLAG_SPEC, SEED_FLAG_SPEC } from '../src/loadtest/cli-args.mjs'
import { listLoadScenarios, resolveLoadScenario } from '../src/loadtest/scenarios/index.mjs'
import { seedLoadtest } from '../src/loadtest/seed.mjs'
import { runLoadtest } from '../src/loadtest/runner.mjs'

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
  accessPageSize = null,
  loopAccessCursor = false,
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

  function readCookieUser(request) {
    const raw = request.headers.cookie ?? ''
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
      const [, , , serverId, channelId] = url.pathname.split('/')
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
        ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token: auth.token })))
        ws.addEventListener('message', event => {
          if (event.data === 'pong') return
          const frame = JSON.parse(event.data)
          const events = frame.type === 'community:events.batch' ? frame.events : [frame]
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
      assert.equal(request.headers['x-alook-community-contract'], '11')
      response.setHeader('X-Alook-Community-Contract', '11')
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
        response.end(JSON.stringify({ contractVersion: 11, serverId, invites: invitesByServer.get(serverId) ?? [] }))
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
          contractVersion: 11,
          channelId,
          relation: 'access',
          members: slice.map(userId => ({ userId })),
          page: { hasMore, nextCursor },
        }))
        return
      }
      const members = sortedIds.map(userId => ({ userId }))
      response.end(JSON.stringify({ contractVersion: 11, channelId, relation: 'access', members }))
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
        type: 'community:events.batch',
        events: [{ type: 'community:message.create', channelId, message }],
      }
      for (const client of activeSockets) {
        if (client.authed && !client.socket.destroyed) sendWsText(client.socket, batch)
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
        contractVersion: 11,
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
        if (frame.type === 'auth' && usersByToken.has(frame.token)) {
          client.authed = true
          const myIndex = wsAuthCount++
          sendWsText(socket, { type: 'auth.ok' })
          if (dropSubscriberIndex !== null && myIndex === dropSubscriberIndex) {
            setTimeout(() => socket.destroy(), 30)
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
            locator(selector) {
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
                wsSocket.send(JSON.stringify({ type: 'auth', token: auth.token }))
              })
              wsSocket.addEventListener('message', event => {
                emitWs('framereceived', { payload: event.data })
                try {
                  const parsed = JSON.parse(event.data)
                  const events = parsed.type === 'community:events.batch' ? parsed.events : [parsed]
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
