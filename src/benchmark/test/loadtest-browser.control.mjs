import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { runLoadtest } from '../src/loadtest/runner.mjs'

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

const usersByEmail = new Map()
const usersByCookie = new Map()
const usersByToken = new Map()
const members = new Set()
const activeSockets = new Set()
const serverId = 'srv_ctrl'
const channelId = 'ch_ctrl'
let nextUser = 1
let nextMsg = 1

async function readJson(req) {
  let body = ''
  for await (const chunk of req) body += chunk
  return body ? JSON.parse(body) : {}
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
</body></html>`)
    return
  }

  res.setHeader('Content-Type', 'application/json')
  if (url.pathname.startsWith('/api/community/')) res.setHeader('X-Alook-Community-Contract', '11')

  if (req.method === 'POST' && url.pathname === '/api/auth/sign-up/email') {
    const body = await readJson(req)
    const user = { id: `u_${nextUser++}`, email: body.email, password: body.password }
    const cookiePair = `session=ctrl-${user.id}`
    usersByEmail.set(body.email, user)
    usersByCookie.set(cookiePair, user)
    members.add(user.id)
    res.setHeader('Set-Cookie', `${cookiePair}; Path=/; HttpOnly`)
    res.end(JSON.stringify({ user: { id: user.id } }))
    return
  }
  if (req.method === 'POST' && url.pathname === '/api/auth/sign-in/email') {
    const body = await readJson(req)
    const user = usersByEmail.get(body.email)
    if (!user || user.password !== body.password) { res.statusCode = 401; res.end(JSON.stringify({ code: 'INVALID' })); return }
    const cookiePair = `session=ctrl-${user.id}`
    usersByCookie.set(cookiePair, user)
    res.setHeader('Set-Cookie', `${cookiePair}; Path=/; HttpOnly`)
    res.end(JSON.stringify({ user: { id: user.id } }))
    return
  }
  const actor = (req.headers.cookie ?? '').split(';').map(s => s.trim()).map(p => usersByCookie.get(p)).find(Boolean)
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
    res.end(JSON.stringify({ contractVersion: 11, channelId, channel: { id: channelId, serverId, name: 'loadtest-broadcast', type: 'text', parentChannelId: null, categoryId: null }, access: { channelId, canRead: true, canSend: true, canCreateDiscussion: false } }))
    return
  }
  if (url.pathname === `/api/community/channels/${channelId}/members`) {
    res.end(JSON.stringify({ contractVersion: 11, channelId, relation: 'access', members: [...members].map(userId => ({ userId })) }))
    return
  }
  if (req.method === 'POST' && url.pathname === `/api/community/channels/${channelId}/messages`) {
    const body = await readJson(req)
    const message = { id: `m_${nextMsg++}`, clientNonce: body.nonce, content: body.content }
    const batch = { type: 'community:events.batch', events: [{ type: 'community:message.create', channelId, message }] }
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
      if (frame.type === 'auth' && usersByToken.has(frame.token)) {
        client.authed = true
        sendWsText(socket, { type: 'auth.ok' })
      }
    } catch {}
  })
})

await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const baseUrl = `http://127.0.0.1:${server.address().port}`
const outDir = await mkdtemp(join(os.tmpdir(), 'loadtest-chromium-control-'))

try {
  const { report } = await runLoadtest({
    scenario: 'channel-broadcast-300',
    baseUrl,
    password: 'chromium-control-password',
    users: 5,
    durationSec: 1,
    ratePerSec: 3,
    browserProbes: 2,
    drainMs: 3000,
    seedIfMissing: true,
    outDir,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
  })
  assert.equal(report.http.succeeded, 3)
  assert.equal(report.ws.connectedSubscribers, 3)
  assert.equal(report.ws.delivered, 9)
  assert.equal(report.browser.connectedProbes, 2)
  assert.equal(report.browser.delivered, 6)
  assert.ok(Number.isFinite(report.browser.visibleMs.p95))
  assert.ok(Number.isFinite(report.browser.nextFrameMs.p95))
  assert.ok(Number.isFinite(report.browser.wsReceiveMs.p95))
  const md = await readFile(`${outDir}/summary.md`, 'utf8')
  assert.ok(md.includes('Browser DOM Visible (2 probes)'))
  console.log(JSON.stringify({
    pass: true,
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
