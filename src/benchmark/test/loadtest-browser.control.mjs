import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash, createHmac } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { runLoadtest } from '../src/loadtest/runner.mjs'
import { buildStaticSessionAccounts } from '../src/loadtest/static-session.mjs'
import { COMMUNITY_CONTRACT_VERSION, COMMUNITY_WS_EVENT_BATCH_TYPE } from '../src/community-contract.mjs'

function sendWsText(socket, payload) {
  if (socket.destroyed) return
  const data = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
  const header = data.length < 126
    ? Buffer.from([0x81, data.length])
    : Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff])
  socket.write(Buffer.concat([header, data]))
}

function decodeWsClientText(buffer) {
  if (buffer.length < 2) return null
  const masked = (buffer[1] & 0x80) !== 0
  let length = buffer[1] & 0x7f
  let offset = 2
  if (length === 126) { length = buffer.readUInt16BE(2); offset = 4 }
  const maskOffset = offset
  if (masked) offset += 4
  if (buffer.length < offset + length) return null
  const payload = Buffer.alloc(length)
  for (let i = 0; i < length; i++) payload[i] = masked ? buffer[offset + i] ^ buffer[maskOffset + (i % 4)] : buffer[offset + i]
  return payload.toString('utf8')
}

const sessionSeed = 'chromium-control-session-seed'
const betterAuthSecret = 'chromium-control-better-auth-secret'
const usersById = new Map()
const sessionsByToken = new Map()
const usersByToken = new Map()
const members = new Set()
const activeSockets = new Set()
const serverId = 'srv_ctrl'
const channelId = 'ch_ctrl'
let nextMsg = 1

async function readJson(req) {
  let body = ''
  for await (const chunk of req) body += chunk
  return body ? JSON.parse(body) : {}
}

function resolveActor(req) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const idx = part.indexOf('=')
    if (idx < 1) continue
    const name = part.slice(0, idx).trim()
    if (name !== 'better-auth.session_token' && name !== '__Secure-better-auth.session_token') continue
    const decoded = decodeURIComponent(part.slice(idx + 1).trim())
    const dot = decoded.lastIndexOf('.')
    if (dot < 1) continue
    const token = decoded.slice(0, dot)
    const sig = decoded.slice(dot + 1)
    if (sig !== createHmac('sha256', betterAuthSecret).update(token).digest('base64')) continue
    const session = sessionsByToken.get(token)
    if (session) return usersById.get(session.userId) ?? null
  }
  return null
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (req.method === 'GET' && url.pathname.startsWith('/c/channels/')) {
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<!doctype html>
<html><body>
  <div data-testid="community-composer-input"><div contenteditable="true"></div></div>
  <div id="messages"></div>
  <script>
    (async () => {
      const auth = await (await fetch('/api/ws/token')).json()
      const ws = new WebSocket('ws://' + location.host + '/api/ws/user?userId=' + encodeURIComponent(auth.userId))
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
</body></html>`)
    return
  }

  res.setHeader('Content-Type', 'application/json')
  if (url.pathname.startsWith('/api/community/')) res.setHeader('X-Alook-Community-Contract', String(COMMUNITY_CONTRACT_VERSION))

  const actor = resolveActor(req)
  if (req.method === 'GET' && url.pathname === '/api/auth/get-session') {
    res.end(JSON.stringify(actor ? { user: { id: actor.id, email: actor.email }, session: { userId: actor.id } } : null))
    return
  }
  if (!actor) { res.statusCode = 401; res.end(JSON.stringify({ error: 'unauthorized' })); return }

  if (url.pathname === '/api/ws/token') {
    const token = `tok-${actor.id}`
    usersByToken.set(token, actor)
    res.end(JSON.stringify({ userId: actor.id, token }))
    return
  }
  if (url.pathname === '/api/community/servers') {
    res.end(JSON.stringify({ servers: [{ id: serverId, name: 'staging-loadtest' }] }))
    return
  }
  if (url.pathname === `/api/community/servers/${serverId}/channels`) {
    res.end(JSON.stringify({ channels: [{ id: channelId, serverId, name: 'loadtest-broadcast', type: 'text', parentChannelId: null, categoryId: null }] }))
    return
  }
  if (url.pathname === `/api/community/servers/${serverId}/members`) {
    res.end(JSON.stringify({ members: [...members].map(userId => ({ userId })), hasMore: false }))
    return
  }
  if (url.pathname === `/api/community/channels/${channelId}`) {
    res.end(JSON.stringify({ contractVersion: COMMUNITY_CONTRACT_VERSION, channelId, channel: { id: channelId, serverId, name: 'loadtest-broadcast', type: 'text', parentChannelId: null, categoryId: null }, access: { channelId, canRead: true, canSend: true, canCreateDiscussion: false } }))
    return
  }
  if (url.pathname === `/api/community/channels/${channelId}/members`) {
    res.end(JSON.stringify({ contractVersion: COMMUNITY_CONTRACT_VERSION, channelId, relation: 'access', members: [...members].map(userId => ({ userId })) }))
    return
  }
  if (req.method === 'POST' && url.pathname === `/api/community/channels/${channelId}/messages`) {
    const body = await readJson(req)
    const message = { id: `m_${nextMsg++}`, clientNonce: body.nonce, content: body.content }
    const batch = { type: COMMUNITY_WS_EVENT_BATCH_TYPE, events: [{ type: 'community:message.create', channelId, message }] }
    for (const c of activeSockets) if (c.authed) sendWsText(c.socket, batch)
    res.statusCode = 201
    res.end(JSON.stringify({ message }))
    return
  }
  res.statusCode = 404
  res.end(JSON.stringify({ error: 'not found' }))
})

server.on('upgrade', (req, socket) => {
  const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  const client = { socket, authed: false }
  activeSockets.add(client)
  socket.on('close', () => activeSockets.delete(client))
  socket.on('data', chunk => {
    const text = decodeWsClientText(chunk)
    if (!text) return
    if (text === 'ping') { sendWsText(socket, 'pong'); return }
    try {
      const frame = JSON.parse(text)
      if (frame.type === 'auth' && frame.communityContract === COMMUNITY_CONTRACT_VERSION && usersByToken.has(frame.token)) {
        client.authed = true
        sendWsText(socket, { type: 'auth.ok', communityContract: COMMUNITY_CONTRACT_VERSION })
      } else if (frame.type === 'auth') {
        sendWsText(socket, { type: 'auth.error', error: 'Unsupported community contract', communityContract: COMMUNITY_CONTRACT_VERSION })
        socket.end()
      }
    } catch {}
  })
})

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`
for (const account of buildStaticSessionAccounts({ baseUrl, users: 5, sessionSeed, betterAuthSecret })) {
  usersById.set(account.userId, { id: account.userId, email: account.email })
  sessionsByToken.set(account.token, { id: account.sessionId, userId: account.userId, token: account.token })
  members.add(account.userId)
}
const outDir = await mkdtemp(join(os.tmpdir(), 'loadtest-chromium-static-control-'))

try {
  const { report } = await runLoadtest({
    scenario: 'channel-broadcast-300',
    authMode: 'static-session',
    baseUrl,
    sessionSeed,
    stagingBetterAuthSecret: betterAuthSecret,
    users: 5,
    durationSec: 1,
    ratePerSec: 3,
    browserProbes: 2,
    drainMs: 3000,
    outDir,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  })
  assert.equal(report.config.authMode, 'static-session')
  assert.equal(report.http.succeeded, 3)
  assert.equal(report.ws.connectedSubscribers, 3)
  assert.equal(report.ws.delivered, 9)
  assert.equal(report.browser.connectedProbes, 2)
  assert.equal(report.browser.delivered, 6)
  assert.ok(Number.isFinite(report.browser.visibleMs.p95))
  assert.ok(Number.isFinite(report.browser.nextFrameMs.p95))
  assert.ok(Number.isFinite(report.browser.wsReceiveMs.p95))
  const md = await readFile(`${outDir}/summary.md`, 'utf8')
  assert.ok(md.includes('auth `static-session`'))
  assert.ok(md.includes('Browser DOM Visible (2 probes)'))
  console.log(JSON.stringify({
    pass: true,
    authMode: report.config.authMode,
    httpP95Ms: report.http.ackMs.p95,
    wsP95Ms: report.ws.receiveMs.p95,
    browserVisibleP95Ms: report.browser.visibleMs.p95,
    browserNextFrameP95Ms: report.browser.nextFrameMs.p95,
  }))
} finally {
  for (const c of activeSockets) c.socket.destroy()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await rm(outDir, { recursive: true, force: true })
}
