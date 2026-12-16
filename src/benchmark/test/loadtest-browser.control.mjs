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
  <nav data-alook="server-rail"><button><svg width="16" height="16"></svg></button></nav>
  <aside data-alook="channel-sidebar"><div data-testid="community-channel-sidebar-scroll"><a href="#">general</a></div></aside>
  <main>
    <div data-alook="message-stream" data-testid="community-message-scroller"><div id="messages" data-message-list-content></div></div>
    <footer data-testid="community-composer-shell" data-alook="composer">
      <div data-testid="community-composer-input"><div contenteditable="true"></div></div>
    </footer>
  </main>
  <div data-base-ui-portal><div role="dialog" hidden><span>portal-node</span></div></div>
  <div data-slot="sheet-portal"><div data-slot="sheet-overlay"></div><div data-slot="sheet-content"><span>sheet-node</span></div></div>
  <div data-slot="tooltip-content">tip</div>
  <div data-slot="dropdown-menu-content"><span>menu-item</span></div>
  <script src="/assets/loadtest-client.js?token=control-query-secret#frag"></script>
</body></html>`)
    return
  }

  if (req.method === 'GET' && url.pathname === '/assets/loadtest-client.js') {
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8')
    res.end(`
      (async () => {
        let received = 0
        const auth = await (await fetch('/api/ws/token')).json()
        const ws = new WebSocket('ws://' + location.host + '/api/ws/user?userId=' + encodeURIComponent(auth.userId))
        ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token: auth.token, communityContract: ${COMMUNITY_CONTRACT_VERSION} })))
        ws.addEventListener('message', function onControlWsMessage(event) {
          if (event.data === 'pong') return
          const frame = JSON.parse(event.data)
          const events = frame.type === ${JSON.stringify(COMMUNITY_WS_EVENT_BATCH_TYPE)} ? frame.events : [frame]
          for (const item of events) {
            if (item.type === 'community:message.create' && item.channelId === ${JSON.stringify(channelId)}) {
              received++
              if (received === 1) {
                const spinUntil = performance.now() + 70
                while (performance.now() < spinUntil) {}
              }
              const row = document.createElement('div')
              row.setAttribute('data-msg-id', item.message.id)
              row.style.minHeight = '16px'
              row.textContent = item.message.content
              document.getElementById('messages').appendChild(row)
            }
          }
        })
      })()
    `)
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
    res.setHeader('Server-Timing', 'total;dur=11.2, auth;dur=1.1, d1;dur=7.5;desc="n=3", d1_max;dur=4.8;desc="INSERT messages", ws_do;dur=2.4;desc="n=2"')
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

  assert.equal(report.attribution.stages.serverTiming.presentCount, 3)
  assert.equal(report.attribution.stages.serverTiming.d1Ms.p50, 7.5)
  assert.equal(report.attribution.stages.serverTiming.d1Queries.p50, 3)
  assert.equal(report.attribution.stages.serverTiming.d1MaxMs.p50, 4.8)
  assert.equal(report.attribution.stages.serverTiming.d1MaxWorstDesc, 'INSERT messages')
  assert.equal(report.attribution.stages.serverTiming.wsDoMs.p50, 2.4)
  assert.ok(Number.isFinite(report.attribution.stages.ackToFirstWsMs.p50))
  assert.ok(Number.isFinite(report.attribution.stages.wsSpreadP95Ms.p95))
  assert.ok(Number.isFinite(report.attribution.stages.browserWsToDomMs.p95))
  assert.ok(Number.isFinite(report.attribution.stages.browserDomToNextFrameMs.p95))
  assert.ok(report.attribution.timeBuckets.length >= 1)
  assert.equal(report.attribution.outliers.length, 3)
  assert.equal(report.attribution.outliers[0].serverTiming.d1MaxMs, 4.8)
  assert.equal(report.attribution.outliers[0].serverTiming.d1MaxDesc, 'INSERT messages')

  const browserAttr = report.browser.attribution
  assert.equal(browserAttr.resources.cdpAvailableProbes, 2)
  assert.ok(browserAttr.resources.snapshotCount >= 2)
  assert.ok(browserAttr.resources.jsHeapUsedMb.initial > 0)
  assert.ok(browserAttr.resources.domNodes.delta >= 3)
  assert.ok(browserAttr.resources.regions.ServerRail.initial > 0)
  assert.ok(browserAttr.resources.regions.ChannelSidebar.initial > 0)
  assert.ok(browserAttr.resources.regions.MessageList.delta >= 3)
  assert.ok(browserAttr.resources.regions.Composer.initial > 0)
  // 3 (base-ui-portal > dialog > span) + 4 (sheet-portal > overlay + content > span) + 1 (tooltip-content) + 2 (dropdown-menu-content > span) = 10
  assert.equal(browserAttr.resources.regions.overlaysPortals.initial, 10)
  assert.equal(browserAttr.resources.regions.svg.initial, 1)

  assert.equal(browserAttr.loaf.supportedProbes, 2)
  assert.ok(browserAttr.loaf.count >= 1, `expected >= 1 real Chromium LoAF entry, got ${browserAttr.loaf.count}`)
  assert.ok(browserAttr.loaf.maxDurationMs >= 50)
  assert.ok(browserAttr.loaf.phaseSplitMs.workBeforeRenderMs >= 0)
  assert.ok(browserAttr.loaf.phaseSplitMs.styleAndLayoutMs >= 0)
  for (const script of browserAttr.loaf.topScripts) {
    if (script.sourceURL) {
      assert.ok(!script.sourceURL.includes('?'), `sourceURL leaked query: ${script.sourceURL}`)
      assert.ok(!script.sourceURL.includes('#'), `sourceURL leaked hash: ${script.sourceURL}`)
    }
  }

  const md = await readFile(`${outDir}/summary.md`, 'utf8')
  const summaryJson = await readFile(`${outDir}/summary.json`, 'utf8')
  assert.ok(md.includes('auth `static-session`'))
  assert.ok(md.includes('Browser DOM Visible (2 probes)'))
  assert.ok(md.includes('## Stage Waterfall Attribution (ms)'))
  assert.ok(md.includes('| Server-Timing: d1_max |'))
  assert.ok(md.includes('INSERT messages'))
  assert.ok(md.includes('## Time-Bucketed Trend (10s buckets)'))
  assert.ok(md.includes('## Top-10 Outlier / Spike Messages'))
  assert.ok(md.includes('## Browser LoAF & Resource Attribution'))
  for (const text of [md, summaryJson]) {
    assert.ok(!text.includes('control-query-secret'), 'leaked script query secret')
    assert.ok(!text.includes(sessionSeed), 'leaked sessionSeed')
    assert.ok(!text.includes(betterAuthSecret), 'leaked betterAuthSecret')
    assert.ok(!text.includes('NaN'), 'output contains NaN')
  }
  console.log(JSON.stringify({
    pass: true,
    authMode: report.config.authMode,
    httpP95Ms: report.http.ackMs.p95,
    wsP95Ms: report.ws.receiveMs.p95,
    browserVisibleP95Ms: report.browser.visibleMs.p95,
    browserNextFrameP95Ms: report.browser.nextFrameMs.p95,
    loafCount: browserAttr.loaf.count,
    loafMaxMs: browserAttr.loaf.maxDurationMs,
    messageListDomDelta: browserAttr.resources.regions.MessageList.delta,
  }))
} finally {
  for (const c of activeSockets) c.socket.destroy()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await rm(outDir, { recursive: true, force: true })
}
