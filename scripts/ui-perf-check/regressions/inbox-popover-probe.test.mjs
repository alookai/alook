import test from 'node:test'
import assert from 'node:assert/strict'
import { triggerInboxAndMeasureWallClock } from '../probes/inbox-popover-probe.mjs'

function withFakeBrowserGlobals(setup, fn) {
  const saved = {
    window: globalThis.window,
    document: globalThis.document,
    performance: globalThis.performance,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    PointerEvent: globalThis.PointerEvent,
    MouseEvent: globalThis.MouseEvent,
  }
  const env = setup()
  Object.assign(globalThis, env.globals)
  return Promise.resolve()
    .then(() => fn(env))
    .finally(() => {
      for (const [key, val] of Object.entries(saved)) {
        if (val === undefined) delete globalThis[key]
        else globalThis[key] = val
      }
    })
}

function makeFakeBrowserEnv({ mobileDrawerOpenAtFrame = 1, messagesReadyAtFrame = 2 } = {}) {
  let nowMs = 100
  let frameCount = 0
  let nextTimerId = 1
  let nextRafId = 1
  const activeTimers = new Map()
  const activeRafs = new Map()
  const dispatchedEvents = []
  const listeners = []

  const hiddenTrigger = {
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
    addEventListener() { throw new Error('should not bind hidden trigger') },
    removeEventListener() {},
    dispatchEvent() { throw new Error('should not dispatch on hidden trigger') },
  }

  const visibleTrigger = {
    getBoundingClientRect: () => ({ width: 40, height: 40 }),
    addEventListener(type, listener, options) {
      listeners.push({
        type,
        listener,
        capture: Boolean(options === true || options?.capture),
        once: Boolean(options?.once),
      })
    },
    removeEventListener(type, listener, options) {
      const capture = Boolean(options === true || options?.capture)
      const idx = listeners.findIndex(
        entry => entry.type === type && entry.listener === listener && entry.capture === capture,
      )
      if (idx >= 0) listeners.splice(idx, 1)
    },
    dispatchEvent(ev) {
      dispatchedEvents.push(ev)
      const matching = listeners.filter(entry => entry.type === ev.type)
      for (const entry of matching) {
        if (entry.once) {
          const idx = listeners.indexOf(entry)
          if (idx >= 0) listeners.splice(idx, 1)
        }
        entry.listener(ev)
      }
      return true
    },
  }

  const drawerEl = {
    hasAttribute: attr => attr === 'data-open',
    getAnimations: () => [],
  }
  const desktopCardEl = {
    closest: () => ({ style: { opacity: '1' }, hasAttribute: attr => attr === 'data-open' }),
    getAnimations: () => [],
  }

  const fakeWindow = {
    setTimeout(cb, ms) {
      const id = nextTimerId++
      activeTimers.set(id, { cb, ms })
      return id
    },
    clearTimeout(id) {
      activeTimers.delete(id)
    },
  }

  const fakeDocument = {
    querySelectorAll(selector) {
      if (selector === '[data-testid="community-inbox-trigger"]') {
        return [hiddenTrigger, visibleTrigger]
      }
      return []
    },
    querySelector(selector) {
      if (selector === '[data-slot="user-bar-swipe"][data-inbox="true"]') {
        return frameCount >= mobileDrawerOpenAtFrame ? drawerEl : null
      }
      if (selector === '[data-alook-userbar-card]') {
        return frameCount >= 1 ? desktopCardEl : null
      }
      if (selector === '[data-slot="inbox-card-messages"] [data-inbox-message-key]') {
        return frameCount >= messagesReadyAtFrame ? {} : null
      }
      return null
    },
  }

  const stepRaf = (dtMs = 16) => {
    nowMs += dtMs
    frameCount += 1
    const entries = Array.from(activeRafs.entries())
    activeRafs.clear()
    for (const [, cb] of entries) cb(nowMs)
  }

  const drainRafs = (steps = 6, dtMs = 16) => {
    for (let i = 0; i < steps && activeRafs.size > 0; i += 1) {
      stepRaf(dtMs)
    }
  }

  return {
    visibleTrigger,
    listeners,
    activeTimers,
    activeRafs,
    dispatchedEvents,
    fakeWindow,
    advanceNow: dt => { nowMs += dt },
    drainRafs,
    globals: {
      window: fakeWindow,
      document: fakeDocument,
      performance: { now: () => nowMs },
      requestAnimationFrame: cb => {
        const id = nextRafId++
        activeRafs.set(id, cb)
        return id
      },
      cancelAnimationFrame: id => {
        activeRafs.delete(id)
      },
      PointerEvent: class FakePointerEvent {
        constructor(type, init = {}) {
          this.type = type
          Object.assign(this, init)
        }
      },
      MouseEvent: class FakeMouseEvent {
        constructor(type, init = {}) {
          this.type = type
          Object.assign(this, init)
        }
      },
    },
  }
}

test('triggerInboxAndMeasureWallClock uses trusted inboxBtn.click() on mobile and measures wall-clock with full cleanup', async () => {
  await withFakeBrowserGlobals(() => makeFakeBrowserEnv(), async (env) => {
    const events = []
    const page = {
      async evaluate(fn, arg) {
        return fn(arg)
      },
    }
    const inboxBtn = {
      async click() {
        events.push('trusted-click')
        assert.equal(env.listeners.length, 1)
        assert.equal(env.listeners[0].type, 'pointerdown')
        assert.equal(env.listeners[0].capture, true)
        assert.equal(env.listeners[0].once, true)
        assert.equal(env.dispatchedEvents.length, 0)

        env.advanceNow(20)
        env.visibleTrigger.dispatchEvent({ type: 'pointerdown', isTrusted: true })
        env.drainRafs(5, 16)
      },
    }

    const result = await triggerInboxAndMeasureWallClock(page, inboxBtn, { mode: 'mobile' })

    assert.deepEqual(events, ['trusted-click'])
    assert.equal(result.firstVisibleMotionMs, 16)
    assert.equal(result.messagesPaintedMs, 48)
    assert.equal(env.listeners.length, 0)
    assert.equal(env.activeTimers.size, 0)
    assert.equal(env.activeRafs.size, 0)
    assert.equal('__alookMobileInboxWallClockPromise' in env.fakeWindow, false)
    assert.equal('__alookMobileInboxWallClockCleanup' in env.fakeWindow, false)
  })
})

test('triggerInboxAndMeasureWallClock cleans up mobile listener and globals when inboxBtn.click() throws', async () => {
  await withFakeBrowserGlobals(() => makeFakeBrowserEnv(), async (env) => {
    const page = {
      async evaluate(fn, arg) {
        return fn(arg)
      },
    }
    const inboxBtn = {
      async click() {
        assert.equal(env.listeners.length, 1)
        assert.equal(env.activeTimers.size, 1)
        assert.ok(env.fakeWindow.__alookMobileInboxWallClockPromise)
        throw new Error('mobile click intercepted')
      },
    }

    await assert.rejects(
      triggerInboxAndMeasureWallClock(page, inboxBtn, { mode: 'mobile' }),
      /mobile click intercepted/,
    )

    assert.equal(env.listeners.length, 0)
    assert.equal(env.activeTimers.size, 0)
    assert.equal(env.activeRafs.size, 0)
    assert.equal('__alookMobileInboxWallClockPromise' in env.fakeWindow, false)
    assert.equal('__alookMobileInboxWallClockCleanup' in env.fakeWindow, false)
  })
})

test('triggerInboxAndMeasureWallClock keeps synthetic dispatch path on desktop without calling inboxBtn.click()', async () => {
  await withFakeBrowserGlobals(() => makeFakeBrowserEnv(), async (env) => {
    let clicked = false
    const page = {
      async evaluate(fn, arg) {
        const promise = fn(arg)
        env.drainRafs(5, 16)
        return promise
      },
    }
    const inboxBtn = {
      async click() {
        clicked = true
      },
    }

    const result = await triggerInboxAndMeasureWallClock(page, inboxBtn, { mode: 'desktop' })

    assert.equal(clicked, false)
    assert.equal(env.dispatchedEvents[0]?.type, 'pointerdown')
    assert.equal(env.dispatchedEvents[0]?.pointerType, 'mouse')
    assert.equal(result.firstVisibleMotionMs, 16)
    assert.equal(result.messagesPaintedMs, 48)
  })
})
