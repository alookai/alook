import test from 'node:test'
import assert from 'node:assert/strict'
import { COMMUNITY_CONTRACT_VERSION } from '@alook/shared/community-contract'
import http from 'node:http'
import { startProxy } from '../src/proxy.mjs'
import { api } from '../src/client.mjs'

test('1000ms request calibration and unselected GET bypass', async () => {
  let upstreamAt
  const server = http.createServer((request, response) => {
    assert.equal(request.headers['x-alook-community-contract'], String(COMMUNITY_CONTRACT_VERSION))
    response.setHeader('X-Alook-Community-Contract', String(COMMUNITY_CONTRACT_VERSION))
    upstreamAt = performance.now()
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ text: '€€' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const injections = []
  const proxy = await startProxy({ upstream: `http://127.0.0.1:${server.address().port}`, delayMs: 1000, emit: e => injections.push(e) })
  try {
    const start = performance.now()
    const result = await api(proxy.url, { cookie: 'test=fixture' }, '/api/community/channels/c/messages', { communityContractVersion: COMMUNITY_CONTRACT_VERSION, method: 'POST', body: { content: '€€' }, requestId: 'test' })
    assert.equal(result.protocolError, false)
    assert.ok(result.wallMs >= 980)
    assert.equal(result.responseBodyBytes, Buffer.byteLength(JSON.stringify({ text: '€€' })))
    assert.ok(upstreamAt - start >= 980)
    assert.equal(injections.length, 1)
    assert.ok(injections[0].actualMs >= 980)
    const get = await api(proxy.url, { cookie: 'test=fixture' }, '/api/community/channels/c/messages', { communityContractVersion: COMMUNITY_CONTRACT_VERSION })
    assert.ok(get.wallMs < 800)
    assert.equal(injections.length, 1)
  } finally { await proxy.close(); await new Promise(resolve => server.close(resolve)) }
})

test('rejects protocol-relative and off-origin request targets with 400 without forwarding', async () => {
  let forwardedCount = 0
  const server = http.createServer((_request, response) => {
    forwardedCount += 1
    response.end('ok')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const proxy = await startProxy({ upstream: `http://127.0.0.1:${server.address().port}`, delayMs: 0 })
  const proxyUrl = new URL(proxy.url)
  const rawRequest = (targetPath) => new Promise((resolve, reject) => {
    const req = http.request({ hostname: proxyUrl.hostname, port: proxyUrl.port, path: targetPath, method: 'GET' }, res => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
  try {
    assert.equal(await rawRequest('//evil.example/steal'), 400)
    assert.equal(await rawRequest('http://evil.example/steal'), 400)
    assert.equal(forwardedCount, 0)
  } finally { await proxy.close(); await new Promise(resolve => server.close(resolve)) }
})
