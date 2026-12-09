import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { resolve, dirname } from 'node:path'
import { prepareFixture, messageEvents, connectReceiver } from '../src/client.mjs'
import {
  COMMUNITY_CONTRACT_VERSION,
  COMMUNITY_WS_EVENT_BATCH_PREFIX,
  COMMUNITY_WS_EVENT_BATCH_TYPE,
} from '../src/community-contract.mjs'

function sendWsText(socket, payload) {
  const data = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload))
  const header = data.length < 126
    ? Buffer.from([0x81, data.length])
    : Buffer.from([0x81, 126, (data.length >> 8) & 0xff, data.length & 0xff])
  socket.write(Buffer.concat([header, data]))
}

function sendWsClose(socket, code, reason = '') {
  const reasonBytes = Buffer.from(reason, 'utf8')
  const payload = Buffer.alloc(2 + reasonBytes.length)
  payload.writeUInt16BE(code, 0)
  reasonBytes.copy(payload, 2)
  const header = Buffer.from([0x88, payload.length])
  socket.end(Buffer.concat([header, payload]))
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

test('COMMUNITY_CONTRACT_VERSION and batch prefix stay aligned with shared contract sources', async () => {
  const sharedDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../shared/src')
  const versionSource = await readFile(resolve(sharedDir, 'business-schema-version.ts'), 'utf8')
  const versionMatch = /BUSINESS_SCHEMA_VERSION\s*=\s*(\d+)/.exec(versionSource)
  assert.ok(versionMatch, 'Expected BUSINESS_SCHEMA_VERSION numeric constant in src/shared/src/business-schema-version.ts')
  const sharedVersion = Number(versionMatch[1])

  const bundleSource = await readFile(resolve(sharedDir, 'community/ws-bundle.ts'), 'utf8')
  const prefixMatch = /COMMUNITY_BROWSER_EVENT_BATCH_TYPE\s*=\s*["']([^"']+)["']/.exec(bundleSource)
  assert.ok(prefixMatch, 'Expected COMMUNITY_BROWSER_EVENT_BATCH_TYPE string constant in src/shared/src/community/ws-bundle.ts')
  const sharedBatchPrefix = prefixMatch[1]

  assert.equal(COMMUNITY_CONTRACT_VERSION, sharedVersion)
  assert.equal(COMMUNITY_WS_EVENT_BATCH_PREFIX, sharedBatchPrefix)
  assert.equal(COMMUNITY_WS_EVENT_BATCH_TYPE, `${sharedBatchPrefix}.v${sharedVersion}`)
})

test('messageEvents parses versioned community:events.batch.vN frames and rejects unversioned/mismatched batch types', () => {
  const msg = { type: 'community:message.create', channelId: 'ch1', message: { id: 'm1', clientNonce: 'n1' } }
  assert.deepEqual(
    messageEvents({ type: COMMUNITY_WS_EVENT_BATCH_TYPE, events: [msg, { type: 'other' }] }),
    [msg],
  )
  assert.deepEqual(messageEvents(msg), [msg])
  assert.deepEqual(messageEvents({ type: 'community:events.batch', events: [msg] }), [])
  assert.deepEqual(messageEvents({ type: `community:events.batch.v${COMMUNITY_CONTRACT_VERSION - 1}`, events: [msg] }), [])
  assert.deepEqual(messageEvents(null), [])
})

test('connectReceiver sends communityContract in auth, delivers versioned batch events, and surfaces auth.error / close code+reason', async () => {
  let mode = 'ok'
  let receivedAuth = null
  const activeSockets = new Set()
  const server = http.createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/api/ws/token') {
      response.end(JSON.stringify({ userId: 'u1', token: 'tok-u1' }))
      return
    }
    response.statusCode = 404
    response.end(JSON.stringify({ error: 'not found' }))
  })
  server.on('upgrade', (request, socket) => {
    activeSockets.add(socket)
    socket.on('close', () => activeSockets.delete(socket))
    const accept = createHash('sha1').update(request.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    socket.once('data', chunk => {
      receivedAuth = JSON.parse(decodeWsClientText(chunk))
      if (mode === 'ok') {
        sendWsText(socket, { type: 'auth.ok', communityContract: COMMUNITY_CONTRACT_VERSION })
        sendWsText(socket, {
          type: COMMUNITY_WS_EVENT_BATCH_TYPE,
          events: [{ type: 'community:message.create', channelId: 'ch1', message: { id: 'm1', clientNonce: 'n1' } }],
        })
      } else if (mode === 'auth.error') {
        sendWsText(socket, {
          type: 'auth.error',
          error: 'Unsupported community contract',
          communityContract: COMMUNITY_CONTRACT_VERSION,
        })
        sendWsClose(socket, 1008, 'Unsupported community contract')
      } else if (mode === 'close-1008') {
        sendWsClose(socket, 1008, 'Policy violation')
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const baseUrl = `http://127.0.0.1:${server.address().port}`
  const account = { userId: 'u1', cookie: 'session=fixture' }

  try {
    const delivered = []
    const receiver = await connectReceiver({ baseUrl, timeoutMs: 2000 }, account, 0, event => delivered.push(event))
    try {
      assert.deepEqual(receivedAuth, {
        type: 'auth',
        token: 'tok-u1',
        communityContract: COMMUNITY_CONTRACT_VERSION,
      })
      for (let i = 0; i < 40 && delivered.length === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.equal(delivered.length, 1)
      assert.equal(delivered[0].messageId, 'm1')
      assert.equal(delivered[0].channelId, 'ch1')
      assert.equal(delivered[0].clientNonce, 'n1')
    } finally {
      receiver.close()
    }

    mode = 'auth.error'
    await assert.rejects(
      connectReceiver({ baseUrl, timeoutMs: 2000, communityContractVersion: COMMUNITY_CONTRACT_VERSION }, account, 0, () => {}),
      new RegExp(`WS auth\\.error: Unsupported community contract \\(server communityContract=${COMMUNITY_CONTRACT_VERSION}\\)`),
    )

    mode = 'close-1008'
    await assert.rejects(
      connectReceiver({ baseUrl, timeoutMs: 2000 }, account, 0, () => {}),
      /WS closed before authentication \(code 1008: Policy violation\)/,
    )
  } finally {
    for (const socket of activeSockets) socket.destroy()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('fixture rejects mismatched protocol, old channel shape, unreadable targets and non-JSON without leaking bodies', async () => {
  let header = '11'
  let channel = { contractVersion: 11, channelId: 'c', channel: { id: 'c', serverId: 's', type: 'text' }, access: { channelId: 'c', canRead: true, canSend: true, canCreateDiscussion: false } }
  let payload = channel
  const server = http.createServer((request, response) => {
    assert.equal(request.headers['x-alook-community-contract'], '11')
    response.setHeader('X-Alook-Community-Contract', header)
    response.setHeader('Content-Type', 'application/json')
    response.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const config = { communityContractVersion: 11, baseUrl: `http://127.0.0.1:${server.address().port}`, receivers: 1, expectedMembers: 2, historyLimit: 20, payloadBytes: [64], fixture: { serverId: 's', channelId: 'c', accounts: [{ userId: 'a', cookie: 'a' }, { userId: 'b', cookie: 'b' }] } }
  try {
    header = '10'
    await assert.rejects(prepareFixture(config), /Fixture API failed/)
    header = '11'
    for (payload of [{ ...channel, contractVersion: 10 }, channel.channel, { ...channel, access: { channelId: 'c' } }, { ...channel, access: { ...channel.access, canSend: false } }]) {
      await assert.rejects(prepareFixture(config), /Invalid current Community channel envelope/)
    }
    payload = '<html>private-upstream-response</html>'
    await assert.rejects(prepareFixture(config), error => !error.message.includes('private-upstream-response'))
  } finally { await new Promise(resolve => server.close(resolve)) }
})
