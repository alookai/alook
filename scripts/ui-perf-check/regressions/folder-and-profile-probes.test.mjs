import test from 'node:test'
import assert from 'node:assert/strict'
import { runMemberProfileCardProbe, runServerRailFolderProbe } from '../runtime-probe.mjs'

function makeTraceRecorder(events) {
  return async (_cdp, _page, scenario, fn) => {
    events.push(`trace:start:${scenario}`)
    await fn()
    events.push(`trace:end:${scenario}`)
    return { result: undefined, analysis: { scenario, metrics: { clsScore: 0 }, hazards: [] } }
  }
}

function makeProfileCardFakePage(events, { authorPoint = { x: 320, y: 240 } } = {}) {
  let cardOpen = false
  let evaluateCount = 0
  const makeLoc = selector => ({
    first() { return this },
    async count() { return 1 },
    async isVisible() {
      if (selector.includes('community-profile-card')) return cardOpen
      return true
    },
    async click() {
      if (selector.includes('data-message-author-line')) cardOpen = true
      events.push(`click:${selector}`)
    },
    async waitFor({ state }) { events.push(`waitFor:${selector}:${state}`) },
  })
  return {
    get cardOpen() { return cardOpen },
    get evaluateCount() { return evaluateCount },
    locator: makeLoc,
    async evaluate() {
      evaluateCount += 1
      events.push('evaluate:authorPoint')
      return authorPoint
    },
    keyboard: {
      async press(key) {
        if (key === 'Escape') cardOpen = false
        events.push(`press:${key}`)
      },
    },
    mouse: {
      async click(x, y) {
        if (authorPoint && x === authorPoint.x && y === authorPoint.y) cardOpen = true
        else cardOpen = false
        events.push(`mouse.click:${x},${y}`)
      },
    },
  }
}

test('runServerRailFolderProbe warms up, traces K expand/collapse cycles, and leaves folder collapsed', async () => {
  const events = []
  let expanded = false
  const makeLoc = selector => ({
    first() { return this },
    async count() { return 1 },
    async getAttribute(name) {
      if (name === 'aria-expanded') return expanded ? 'true' : 'false'
      return null
    },
    async click() {
      expanded = !expanded
      events.push(`click:${selector}:expanded=${expanded}`)
    },
    async waitFor({ state }) {
      events.push(`waitFor:${selector}:${state}`)
    },
  })
  const page = {
    locator: makeLoc,
    async waitForTimeout(ms) { events.push(`wait:${ms}`) },
  }
  const coveredSurfaces = new Set()
  const scenarioTraces = []

  await runServerRailFolderProbe({
    page,
    cdp: {},
    dataset: { railFolder: { id: 'fld-1', name: 'PerfCheck Folder', serverIds: ['s1', 's2'] } },
    coveredSurfaces,
    scenarioTraces,
    settleFramesFn: async (_page, n) => { events.push(`settle:${n}`) },
    withCdpTraceFn: makeTraceRecorder(events),
    cycles: 2,
    transitionWaitMs: 240,
  })

  assert.equal(coveredSurfaces.has('server_rail_folder_toggle'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'server_rail_folder_toggle')
  assert.equal(expanded, false)

  const traceStart = events.indexOf('trace:start:server_rail_folder_toggle')
  const traceEnd = events.indexOf('trace:end:server_rail_folder_toggle')
  assert.ok(traceStart > 0)
  const traced = events.slice(traceStart + 1, traceEnd)
  assert.equal(traced.filter(e => e.includes('expanded=true')).length, 2)
  assert.equal(traced.filter(e => e.includes('expanded=false')).length, 2)
  assert.equal(traced.filter(e => e === 'wait:240').length, 4)
})

test('runMemberProfileCardProbe pre-computes author coords outside CDP trace, verifies 0 leak delta, and cleans up', async () => {
  const events = []
  const page = makeProfileCardFakePage(events)
  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const leakProbes = []
  let sampleIdx = 0

  await runMemberProfileCardProbe({
    page,
    cdp: {},
    coveredSurfaces,
    scenarioTraces,
    leakProbes,
    settleFramesFn: async (_page, n) => { events.push(`settle:${n}`) },
    withCdpTraceFn: makeTraceRecorder(events),
    sampleCdpMetricsFn: async () => {
      sampleIdx += 1
      return { nodes: 420, listeners: 85, jsHeapUsedMb: 22 }
    },
    cycles: 3,
  })

  assert.equal(coveredSurfaces.has('member_profile_card'), true)
  assert.equal(scenarioTraces.length, 1)
  assert.equal(scenarioTraces[0].scenario, 'member_profile_card')
  assert.equal(sampleIdx, 4)
  assert.equal(leakProbes.length, 1)
  assert.equal(leakProbes[0].cycleName, 'member_profile_card_open_close')
  assert.equal(leakProbes[0].nodeDelta, 0)
  assert.equal(leakProbes[0].listenerDelta, 0)
  assert.equal(leakProbes[0].hazards.length, 0)
  assert.equal(page.cardOpen, false)

  const traceStart = events.indexOf('trace:start:member_profile_card')
  const traceEnd = events.indexOf('trace:end:member_profile_card')
  assert.ok(traceStart > 0)
  const traced = events.slice(traceStart + 1, traceEnd)
  assert.equal(traced.includes('evaluate:authorPoint'), false, 'must not call page.evaluate inside CDP trace')
  assert.equal(traced.filter(e => e === 'mouse.click:320,240').length, 3)
  assert.equal(traced.filter(e => e === 'press:Escape').length, 3)
})

test('runMemberProfileCardProbe flags monotonic DOM node and listener leaks across 4 cycles', async () => {
  const events = []
  const page = makeProfileCardFakePage(events)
  const coveredSurfaces = new Set()
  const scenarioTraces = []
  const leakProbes = []
  let sampleIdx = 0

  await runMemberProfileCardProbe({
    page,
    cdp: {},
    coveredSurfaces,
    scenarioTraces,
    leakProbes,
    settleFramesFn: async () => {},
    withCdpTraceFn: makeTraceRecorder(events),
    sampleCdpMetricsFn: async () => {
      sampleIdx += 1
      return {
        nodes: 420 + sampleIdx * 100,
        listeners: 85 + sampleIdx * 50,
        jsHeapUsedMb: 22 + sampleIdx,
      }
    },
    cycles: 2,
  })

  assert.equal(leakProbes.length, 1)
  assert.equal(leakProbes[0].nodeDelta, 300)
  assert.equal(leakProbes[0].listenerDelta, 150)
  assert.deepEqual(
    leakProbes[0].hazards.map(h => h.ruleId).sort(),
    ['runtime-navigation-dom-leak', 'runtime-navigation-listener-leak'],
  )
})
