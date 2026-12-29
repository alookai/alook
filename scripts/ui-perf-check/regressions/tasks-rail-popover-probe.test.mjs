import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  createLiveBotTaskFixture,
  runTasksRailPopoverProbe,
} from '../runtime-probe.mjs'

function makeFakeSocket({ failOnOpen = false } = {}) {
  const sentFrames = []
  let closed = false
  const emitter = new EventEmitter()
  emitter.readyState = 1
  emitter.addEventListener = (ev, fn) => emitter.once(ev, fn)
  emitter.send = frame => sentFrames.push(JSON.parse(frame))
  emitter.close = () => {
    closed = true
    emitter.readyState = 3
    queueMicrotask(() => emitter.emit('close'))
  }
  queueMicrotask(() => emitter.emit(failOnOpen ? 'error' : 'open', new Error('ws boom')))
  return { emitter, sentFrames, isClosed: () => closed }
}

test('createLiveBotTaskFixture enrolls bot, creates live mark, cleans up, and recovers on 409', async () => {
  const reqLog = []
  const fetchLog = []
  let pairAttempts = 0
  let sock = null

  const fakeClient = {
    async auth() { return { user: { id: 'u1' } } },
    async req(method, path, body) {
      reqLog.push({ method, path, body })
      if (path === '/api/community/machines/pair') {
        pairAttempts += 1
        if (pairAttempts === 1) {
          const err = new Error('MACHINE_LIMIT_REACHED')
          err.status = 409
          throw err
        }
        return { tokenId: 'tok_task' }
      }
      if (path === '/api/community/machines?view=list') {
        return { machines: [{ id: 'm_task', status: pairAttempts === 1 ? 'offline' : 'online' }] }
      }
      if (path === '/api/community/bots') return { bot: { id: 'bot_task' } }
      if (path === '/api/community/servers') {
        return { servers: [{ id: 'srv-a', name: 'PerfCheck Alpha', discriminator: '1234' }] }
      }
      if (path === '/api/community/servers/srv-a/channels') {
        return { channels: [{ id: 'ch-large', name: 'perf-large' }] }
      }
      if (path === '/api/community/channels/ch-large/messages?limit=10') {
        return { messages: [{ id: 'msg-1', seq: 7 }] }
      }
      if (path === '/api/community/servers/srv-a/invites') {
        return { invite: { code: 'inv_task' } }
      }
      return {}
    },
  }

  const fetchFn = async (url, init) => {
    const parsedBody = init?.body ? JSON.parse(init.body) : null
    fetchLog.push({ url, method: init?.method, auth: init?.headers?.authorization, body: parsedBody })
    if (url.endsWith('/api/community/daemon/activate')) {
      return { ok: true, status: 200, async json() { return { machineId: 'm_task', credential: 'cred_task' } } }
    }
    if (url.endsWith('/api/community/daemon/enroll-agent')) {
      return { ok: true, status: 200, async json() { return { runnerKey: 'rk_task' } } }
    }
    return { ok: true, status: 200, async json() { return { ok: true } } }
  }

  const fixture = await createLiveBotTaskFixture({
    baseUrl: 'http://localhost:3000',
    dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large' } },
    httpClientFactory: () => fakeClient,
    webSocketFactory: () => {
      sock = makeFakeSocket()
      return sock.emitter
    },
    fetchFn,
    pollDelayMs: 0,
  })

  assert.equal(fixture.botId, 'bot_task')
  assert.equal(fixture.machineId, 'm_task')
  assert.equal(fixture.channelRef, '/PerfCheck Alpha#1234/perf-large')
  assert.equal(fixture.seq, 7)
  assert.equal(sock.sentFrames[0].type, 'ready')
  assert.ok(
    reqLog.some(r => r.method === 'DELETE' && r.path === '/api/community/machines/m_task' && r.body?.cascade === true),
  )
  const markPut = fetchLog.find(
    f => f.method === 'PUT' && f.url.endsWith('/api/community/messages/resolve/properties'),
  )
  assert.deepEqual(markPut.body, {
    channel: '/PerfCheck Alpha#1234/perf-large',
    seq: 7,
    property: { type: 'mark', value: true, note: 'PerfCheck live bot task' },
  })
  assert.equal(markPut.auth, 'Bearer rk_task')

  await fixture.cleanup()
  assert.equal(sock.isClosed(), true)
  assert.ok(
    fetchLog.some(
      f => f.method === 'DELETE' && f.url.endsWith('/api/community/messages/resolve/properties'),
    ),
  )
  assert.ok(reqLog.some(r => r.method === 'DELETE' && r.path === '/api/community/bots/bot_task'))

  // Cleans up machine + bot when mark creation fails
  const errReqLog = []
  await assert.rejects(
    createLiveBotTaskFixture({
      baseUrl: 'http://localhost:3000',
      dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large', name: 'Alpha', discriminator: '1234' } },
      httpClientFactory: () => ({
        async auth() { return { user: { id: 'u1' } } },
        async req(method, path) {
          errReqLog.push(`${method} ${path}`)
          if (path === '/api/community/machines/pair') return { tokenId: 'tok_err' }
          if (path === '/api/community/machines?view=list') return { machines: [{ id: 'm_err', status: 'online' }] }
          if (path === '/api/community/bots') return { bot: { id: 'bot_err' } }
          if (path === '/api/community/servers/srv-a/channels') {
            return { channels: [{ id: 'ch-large', name: 'perf-large' }] }
          }
          if (path === '/api/community/channels/ch-large/messages?limit=10') return { messages: [{ id: 'm1', seq: 3 }] }
          if (path === '/api/community/servers/srv-a/invites') return { code: 'inv_err' }
          return {}
        },
      }),
      webSocketFactory: () => makeFakeSocket().emitter,
      fetchFn: async (url, init) => {
        if (url.endsWith('/api/community/daemon/activate')) {
          return { ok: true, status: 200, async json() { return { machineId: 'm_err', credential: 'c_err' } } }
        }
        if (url.endsWith('/api/community/daemon/enroll-agent')) {
          return { ok: true, status: 200, async json() { return { runnerKey: 'rk_err' } } }
        }
        if (init?.method === 'PUT') return { ok: false, status: 500 }
        return { ok: true, status: 200, async json() { return {} } }
      },
      pollDelayMs: 0,
    }),
    /Bot mark creation failed/,
  )
  assert.ok(errReqLog.includes('DELETE /api/community/bots/bot_err'))
  assert.ok(errReqLog.includes('DELETE /api/community/machines/m_err'))
})

test('runTasksRailPopoverProbe traces pinned open/close, runs 4-cycle leak probe, and fails closed', async () => {
  const events = []
  let popoverOpen = false
  let cleanedUp = false
  const makeLoc = selector => ({
    first() { return this },
    async isVisible() {
      if (selector.includes('tasks-popover')) return popoverOpen
      if (selector.includes('tasks-close')) return popoverOpen
      return true
    },
    async click() {
      events.push(`click:${selector}`)
      if (selector.includes('tasks-close')) popoverOpen = false
      else if (selector.includes('rail-tasks')) popoverOpen = !popoverOpen
    },
    async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
  })
  const page = {
    locator: makeLoc,
    mouse: { async move(x, y) { events.push(`mouse.move:${x},${y}`) } },
  }
  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const leakProbes = []
  let sampleIdx = 0

  await runTasksRailPopoverProbe({
    page,
    cdp: {},
    baseUrl: 'http://localhost:3000',
    dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large' } },
    coveredSurfaces,
    scenarioTraces,
    leakProbes,
    setupBotTaskFn: async () => ({
      botId: 'bot_task',
      machineId: 'm_task',
      async cleanup() { cleanedUp = true },
    }),
    settleFramesFn: async (_p, n) => { events.push(`settle:${n}`) },
    withCdpTraceFn: async (_cdp, _page, scenario, fn, opts) => {
      events.push(`trace:start:${scenario}`)
      await fn()
      popoverOpen = true
      await opts.beforeRetry()
      assert.equal(popoverOpen, false)
      events.push(`trace:end:${scenario}`)
      return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
    },
    sampleCdpMetricsFn: async () => {
      sampleIdx += 1
      return { nodes: 1400, listeners: 800 }
    },
  })

  assert.equal(coveredSurfaces.has('tasks_rail_popover'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'tasks_rail_popover_toggle')
  assert.equal(sampleIdx, 4)
  assert.equal(leakProbes.length, 1)
  assert.equal(leakProbes[0].cycleName, 'tasks_rail_popover_open_close')
  assert.equal(leakProbes[0].hazards.length, 0)
  assert.equal(cleanedUp, true)
  assert.equal(popoverOpen, false)

  const traceStart = events.indexOf('trace:start:tasks_rail_popover_toggle')
  const traceEnd = events.indexOf('trace:end:tasks_rail_popover_toggle')
  const traced = events.slice(traceStart + 1, traceEnd)
  assert.ok(traced.includes('click:[data-testid="community-server-rail-tasks"]'))
  assert.ok(traced.includes('waitFor:[data-testid="community-server-rail-tasks-popover"]:visible'))
  assert.ok(traced.includes('waitFor:[data-testid="bot-tasks-overview"]:visible'))
  assert.ok(traced.includes('click:[data-testid="community-server-rail-tasks-close"]'))

  // Fails closed when fixture setup returns null
  await assert.rejects(
    runTasksRailPopoverProbe({
      page,
      cdp: {},
      baseUrl: 'http://localhost:3000',
      dataset: { serverA: { id: 'srv-a', largeCh: 'ch-large' } },
      coveredSurfaces: new Set(),
      scenarioTraces: [],
      leakProbes: [],
      setupBotTaskFn: async () => null,
    }),
    /tasks_rail_popover.*fail-closed/,
  )
})
