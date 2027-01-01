import {
  analyzeNavigationLeak,
  sampleCdpMetrics,
  settleFrames,
} from '../lib.mjs'
import { LEAK_PROBE_STEADY_BUDGET } from '../config.mjs'
import { communityHeaders, CURRENT_DAEMON_VERSION, HttpClient, OWNER_EMAIL } from './dataset-seeder.mjs'
import { runMobileInboxDrawerProbe } from './inbox-popover-probe.mjs'
import { analyzeThemeSwitchFloor } from './journey-floor-analyzers.mjs'
import { waitForPainted, withAlookCdpTrace } from './shell-and-channel-probes.mjs'

export const HOME_MODULE_ROUTE_PATHS = [
  '/c/me/friends',
  '/c/me/machines',
  '/c/me/bots',
  '/c/me/schedule',
  '/c/me/privacy',
]

export async function runQuickSwitcherProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
}) {
  const triggerBtn = page.locator('[data-testid="community-server-rail-quick-switcher"]:visible').first()
  if (!(await triggerBtn.count())) return

  const dialog = page.locator('[data-slot="quick-switcher-dialog"]').first()
  const input = dialog.locator('[role="combobox"]').first()

  const ensureClosed = async () => {
    if (await dialog.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  await triggerBtn.click()
  await input.waitFor({ state: 'visible', timeout: 8000 })
  await settleFramesFn(page, 2)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden', timeout: 5000 })
  await settleFramesFn(page, 2)

  coveredSurfaces.add('quick_switcher')
  const { analysis } = await withCdpTraceFn(
    cdp,
    page,
    'quick_switcher_spotlight',
    async () => {
      await triggerBtn.click()
      await input.waitFor({ state: 'visible', timeout: 8000 })
      await settleFramesFn(page, 2)
      await page.keyboard.type('prfl', { delay: 12 })
      await settleFramesFn(page, 2)
      await page.keyboard.press('ArrowDown')
      await settleFramesFn(page, 2)
      await page.keyboard.press('ArrowUp')
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 5000 })
      await settleFramesFn(page, 2)
    },
    { beforeRetry: ensureClosed },
  )
  scenarioTraces.push(analysis)

  const switcherSamples = []
  for (let c = 1; c <= 4; c++) {
    await triggerBtn.click()
    await input.waitFor({ state: 'visible', timeout: 8000 })
    await page.keyboard.type('prfl', { delay: 8 })
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden', timeout: 5000 })
    await settleFramesFn(page, 2)
    const m = await sampleCdpMetricsFn(cdp)
    switcherSamples.push({ cycle: c, ...m })
  }
  leakProbes.push(
    analyzeNavigationLeak({
      cycleName: 'quick_switcher_open_close',
      samples: switcherSamples,
      budget: LEAK_PROBE_STEADY_BUDGET,
    }),
  )
}

export async function runOfflineMachineAlertProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
}) {
  const triggerBtn = page.locator('[data-testid="community-server-rail-offline-machines"]').first()
  if ((await triggerBtn.count()) === 0) return

  const popover = page.locator('[data-testid="community-server-rail-offline-machines-popover"]').first()
  const ensureClosed = async () => {
    if (await popover.isVisible().catch(() => false)) {
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }

  await triggerBtn.click()
  await popover.waitFor({ state: 'visible', timeout: 8000 })
  await settleFramesFn(page, 2)
  await page.keyboard.press('Escape')
  await popover.waitFor({ state: 'hidden', timeout: 5000 })
  await settleFramesFn(page, 2)

  coveredSurfaces.add('offline_machine_alert')
  const { analysis } = await withCdpTraceFn(
    cdp,
    page,
    'offline_machine_alert_popover',
    async () => {
      await triggerBtn.click()
      await popover.waitFor({ state: 'visible', timeout: 8000 })
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await popover.waitFor({ state: 'hidden', timeout: 5000 })
      await settleFramesFn(page, 2)
    },
    { beforeRetry: ensureClosed },
  )
  scenarioTraces.push(analysis)

  const alertSamples = []
  for (let c = 1; c <= 4; c++) {
    await triggerBtn.click()
    await popover.waitFor({ state: 'visible', timeout: 8000 })
    await page.keyboard.press('Escape')
    await popover.waitFor({ state: 'hidden', timeout: 5000 })
    await settleFramesFn(page, 2)
    const m = await sampleCdpMetricsFn(cdp)
    alertSamples.push({ cycle: c, ...m })
  }
  leakProbes.push(
    analyzeNavigationLeak({
      cycleName: 'offline_machine_alert_open_close',
      samples: alertSamples,
      budget: LEAK_PROBE_STEADY_BUDGET,
    }),
  )
}

export async function createLiveBotFixture({
  baseUrl,
  hostname,
  botName,
  replaceMachineId = null,
  httpClientFactory = url => new HttpClient(url),
  webSocketFactory = (url, opts) => new globalThis.WebSocket(url, opts),
  fetchFn = globalThis.fetch,
  pollDelayMs = 100,
  failClosed = false,
  onBotReady,
}) {
  const fail = msg => {
    if (failClosed) throw new Error(msg)
    return null
  }
  const owner = httpClientFactory(baseUrl)
  await owner.auth(OWNER_EMAIL, 'PerfCheck Owner')

  let pair
  try {
    pair = await owner.req('POST', '/api/community/machines/pair')
  } catch (err) {
    if (err?.status !== 409) throw err
    let victimId = replaceMachineId
    if (!victimId) {
      const list = await owner.req('GET', '/api/community/machines?view=list').catch(() => ({ machines: [] }))
      victimId = list?.machines?.[0]?.id ?? null
    }
    if (!victimId) throw err
    await owner.req('DELETE', `/api/community/machines/${encodeURIComponent(victimId)}`, { cascade: true })
    pair = await owner.req('POST', '/api/community/machines/pair')
  }
  if (!pair?.tokenId) return fail(`Machine pair did not return tokenId for ${botName}`)

  const activateRes = await fetchFn(`${baseUrl}/api/community/daemon/activate`, {
    method: 'POST',
    headers: { authorization: `Bearer ${pair.tokenId}`, ...communityHeaders(baseUrl) },
    body: JSON.stringify({
      hostname,
      platform: 'darwin',
      arch: 'arm64',
      runtimeReport: [{ id: 'codex-cli', status: 'healthy' }],
    }),
  })
  if (!activateRes.ok) return fail(`Daemon activate failed (${activateRes.status}) for ${botName}`)
  const activated = await activateRes.json()
  const machineId = activated?.machineId ?? null
  const credential = activated?.credential ?? null
  if (!machineId || !credential) return fail(`Daemon activate missing credentials for ${botName}`)

  const wsUrl = `${baseUrl.replace(/^http/, 'ws')}/api/ws/community-machine`
  const socket = webSocketFactory(wsUrl, { headers: { authorization: `Bearer ${credential}` } })
  let botId = null
  let extraCleanup = null
  const cleanup = async () => {
    if (extraCleanup) await extraCleanup().catch(() => {})
    try {
      if (socket.readyState === 0 || socket.readyState === 1) {
        const closed = new Promise(resolveClose => {
          const timer = setTimeout(resolveClose, 2000)
          socket.addEventListener('close', () => {
            clearTimeout(timer)
            resolveClose()
          }, { once: true })
        })
        socket.close()
        await closed
      }
    } catch {}
    if (botId) await owner.req('DELETE', `/api/community/bots/${encodeURIComponent(botId)}`).catch(() => {})
    await owner
      .req('DELETE', `/api/community/machines/${encodeURIComponent(machineId)}`, { cascade: true })
      .catch(() => {})
  }

  try {
    await new Promise((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error(`${botName} WS open timeout`)), 10000)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolveOpen()
      }, { once: true })
      socket.addEventListener('error', err => {
        clearTimeout(timer)
        rejectOpen(err instanceof Error ? err : new Error(`${botName} WS error`))
      }, { once: true })
    })
    socket.send(JSON.stringify({
      type: 'ready',
      hostname,
      platform: 'darwin',
      arch: 'arm64',
      osRelease: '24.0',
      daemonVersion: CURRENT_DAEMON_VERSION,
      runtimeReport: [{ id: 'codex-cli', status: 'healthy' }],
      runningAgents: [],
      capabilities: ['control-heartbeat-v1'],
    }))
    for (let i = 0; i < 30; i += 1) {
      const current = await owner.req('GET', '/api/community/machines?view=list').catch(() => ({ machines: [] }))
      if ((current?.machines ?? []).some(m => m.id === machineId && m.status === 'online')) break
      if (pollDelayMs > 0) await new Promise(r => setTimeout(r, pollDelayMs))
    }
    const createdBot = await owner.req('POST', '/api/community/bots', {
      name: botName,
      machineId,
      runtime: 'codex-cli',
    })
    botId = createdBot?.bot?.id ?? null
    if (!botId) {
      await cleanup()
      return fail(`Bot creation did not return bot.id for ${botName}`)
    }
    const extra = onBotReady ? await onBotReady({ owner, socket, botId, machineId, credential }) : null
    if (typeof extra?.cleanup === 'function') extraCleanup = extra.cleanup
    return { ...(extra ?? {}), botId, machineId, cleanup }
  } catch (err) {
    await cleanup()
    throw err
  }
}

export async function createLiveActiveSessionsFixture(opts) {
  return createLiveBotFixture({
    ...opts,
    hostname: 'perf-active-host',
    botName: 'PerfActiveBot',
    onBotReady: ({ socket, botId }) => {
      const nowIso = new Date().toISOString()
      socket.send(JSON.stringify({
        type: 'agent_activity',
        agentId: botId,
        state: 'running',
        mainState: 'running',
        clones: [{
          handle: 'PerfActiveBot#0001',
          purpose: 'PerfCheck active task',
          status: 'working',
          createdAt: nowIso,
          workingSince: nowIso,
          backend: 'codex-cli',
        }],
      }))
    },
  })
}

export async function runRailMeterPopoverProbe({
  page,
  cdp,
  fixture,
  surface,
  scenario,
  leakCycleName,
  triggerSelector,
  popoverSelector,
  closeSelector,
  bodySelector = null,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
}) {
  const triggerBtn = page.locator(triggerSelector).first()
  const popover = page.locator(popoverSelector).first()
  const body = bodySelector ? page.locator(bodySelector).first() : null
  const closeBtn = page.locator(closeSelector).first()

  const closePopover = async () => {
    if (await closeBtn.isVisible().catch(() => false)) await closeBtn.click()
    else if (await popover.isVisible().catch(() => false)) await triggerBtn.click().catch(() => {})
    await popover.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    if (page.mouse?.move) await page.mouse.move(4, 4)
    await settleFramesFn(page, 2)
  }
  const openPopover = async () => {
    await triggerBtn.click()
    await popover.waitFor({ state: 'visible', timeout: 8000 })
    if (body) await body.waitFor({ state: 'visible', timeout: 8000 })
    await closeBtn.waitFor({ state: 'visible', timeout: 8000 })
    await settleFramesFn(page, 2)
  }
  const ensureClosed = async () => {
    if (await popover.isVisible().catch(() => false)) await closePopover()
  }

  try {
    await triggerBtn.waitFor({ state: 'visible', timeout: 15000 })
    await settleFramesFn(page, 2)
    await openPopover()
    await closePopover()

    coveredSurfaces.add(surface)
    const { analysis } = await withCdpTraceFn(
      cdp,
      page,
      scenario,
      async () => {
        await openPopover()
        await closePopover()
      },
      { beforeRetry: ensureClosed },
    )
    scenarioTraces.push(analysis)

    const samples = []
    for (let c = 1; c <= 4; c += 1) {
      await openPopover()
      await closePopover()
      const m = await sampleCdpMetricsFn(cdp)
      samples.push({ cycle: c, ...m })
    }
    leakProbes.push(analyzeNavigationLeak({ cycleName: leakCycleName, samples, budget: LEAK_PROBE_STEADY_BUDGET }))
  } finally {
    await ensureClosed().catch(() => {})
    await fixture.cleanup().catch(() => {})
    await triggerBtn.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
    await settleFramesFn(page, 2)
  }
}

export async function runActiveSessionsPopoverProbe({
  baseUrl,
  replaceMachineId = null,
  setupActiveSessionFn = createLiveActiveSessionsFixture,
  ...rest
}) {
  const fixture = await setupActiveSessionFn({ baseUrl, replaceMachineId })
  if (!fixture) return
  await runRailMeterPopoverProbe({
    ...rest,
    fixture,
    surface: 'active_sessions_popover',
    scenario: 'active_sessions_popover_toggle',
    leakCycleName: 'active_sessions_popover_open_close',
    triggerSelector: '[data-testid="community-server-rail-active-sessions"]',
    popoverSelector: '[data-testid="community-server-rail-active-sessions-popover"]',
    closeSelector: '[data-testid="community-server-rail-active-sessions-close"]',
  })
}

export async function runThemeSwitchProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  transitionWaitMs = 520,
}) {
  const settingsBtn = page.locator('[data-testid="community-user-settings-open"]').first()
  if ((await settingsBtn.count()) === 0) return

  const settingsShell = page.locator('[data-testid="community-settings-shell"]').first()
  const settingsClose = page.locator('[data-testid="community-settings-close"]').first()
  const appearanceTab = page.locator('[data-testid="community-settings-tab-appearance"]').first()
  const lightBtn = page.locator('[data-testid="community-settings-shell"] button:has-text("Light")').first()
  const darkBtn = page.locator('[data-testid="community-settings-shell"] button:has-text("Dark")').first()

  const readRootThemeState = () => page.evaluate(() => {
    const root = document.documentElement
    return {
      hasDarkClass: root.classList.contains('dark'),
      hasLightClass: root.classList.contains('light'),
      colorMode: root.getAttribute('data-color-mode'),
      tnMode: root.getAttribute('data-tn-mode'),
      colorScheme: root.style.colorScheme || '',
    }
  })

  const switchToMode = async (targetMode) => {
    const btn = targetMode === 'dark' ? darkBtn : lightBtn
    await btn.click()
    await page.waitForFunction(
      expected => {
        const root = document.documentElement
        return root.classList.contains(expected)
          && root.getAttribute('data-color-mode') === expected
      },
      targetMode,
      { timeout: 5000 },
    ).catch(() => {})
    if (transitionWaitMs > 0) await page.waitForTimeout(transitionWaitMs)
    await settleFramesFn(page, 2)

    const state = await readRootThemeState()
    const mismatches = []
    const expectedClassOk = targetMode === 'dark' ? state.hasDarkClass : state.hasLightClass
    if (!expectedClassOk) mismatches.push(`missing html.${targetMode}`)
    if (state.colorMode !== targetMode) {
      mismatches.push(`data-color-mode=${state.colorMode ?? 'null'} (expected ${targetMode})`)
    }
    if (state.tnMode !== targetMode) {
      mismatches.push(`data-tn-mode=${state.tnMode ?? 'null'} (expected ${targetMode})`)
    }
    if (state.colorScheme && !state.colorScheme.includes(targetMode)) {
      mismatches.push(`colorScheme=${state.colorScheme} (expected ${targetMode})`)
    }
    return { ok: mismatches.length === 0, mismatches }
  }

  let initialMode = 'light'
  try {
    await settingsBtn.click()
    await settingsShell.waitFor({ state: 'visible', timeout: 8000 })
    await appearanceTab.click()
    await darkBtn.waitFor({ state: 'visible', timeout: 8000 })
    await settleFramesFn(page, 2)

    initialMode = (await readRootThemeState()).hasDarkClass ? 'dark' : 'light'

    await switchToMode('dark')
    await switchToMode('light')

    const ensureLightMode = async () => {
      const state = await readRootThemeState()
      if (state.hasDarkClass || state.colorMode !== 'light') {
        await switchToMode('light')
      }
    }

    coveredSurfaces.add('theme_switch')
    const attemptFloors = []
    const { result: floorResult, analysis } = await withCdpTraceFn(
      cdp,
      page,
      'theme_switch',
      async () => {
        const toDark = await switchToMode('dark')
        const toLight = await switchToMode('light')
        const floor = analyzeThemeSwitchFloor({
          scenario: 'theme_switch',
          transitionsCompleted: Number(toDark.ok) + Number(toLight.ok),
          expectedTransitions: 2,
          modeMismatches: [...toDark.mismatches, ...toLight.mismatches],
        })
        attemptFloors.push(floor)
        return floor
      },
      { beforeRetry: ensureLightMode },
    )
    const selectedFloor =
      floorResult && typeof floorResult === 'object' && Array.isArray(floorResult.hazards)
        ? floorResult
        : (attemptFloors.at(-1) ?? null)
    if (selectedFloor) {
      analysis.themeSwitchFloor = selectedFloor
      analysis.hazards.push(...selectedFloor.hazards)
    }
    scenarioTraces.push(analysis)
  } finally {
    const currentState = await readRootThemeState().catch(() => null)
    const currentMode = currentState ? (currentState.hasDarkClass ? 'dark' : 'light') : null
    if (currentMode !== null && currentMode !== initialMode) {
      await switchToMode(initialMode).catch(() => {})
    }
    if (await settingsShell.isVisible().catch(() => false)) {
      await settingsClose.click().catch(() => {})
      await settingsShell.waitFor({ state: 'hidden', timeout: 8000 }).catch(() => {})
      await settleFramesFn(page, 2)
    }
  }
}

export async function runServerRailFolderProbe({
  page,
  cdp,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  cycles = 2,
  transitionWaitMs = 240,
}) {
  const folderId = dataset?.railFolder?.id
  if (!folderId) return

  const folderSelector = `[data-testid="community-server-folder-${folderId}"]`
  const folderBtn = page.locator(folderSelector).first()
  if ((await folderBtn.count()) === 0) return

  const expandedBtn = page.locator(`${folderSelector}[aria-expanded="true"]`).first()
  const collapsedBtn = page.locator(`${folderSelector}[aria-expanded="false"]`).first()

  const waitTransition = async () => {
    if (transitionWaitMs > 0) await page.waitForTimeout(transitionWaitMs)
    await settleFramesFn(page, 2)
  }

  const ensureCollapsed = async () => {
    if ((await folderBtn.getAttribute('aria-expanded')) === 'true') {
      await folderBtn.click()
      await collapsedBtn.waitFor({ state: 'visible', timeout: 5000 })
      await waitTransition()
    }
  }

  try {
    await ensureCollapsed()

    await folderBtn.click()
    await expandedBtn.waitFor({ state: 'visible', timeout: 5000 })
    await waitTransition()
    await folderBtn.click()
    await collapsedBtn.waitFor({ state: 'visible', timeout: 5000 })
    await waitTransition()

    coveredSurfaces.add('server_rail_folder_toggle')
    const { analysis } = await withCdpTraceFn(
      cdp,
      page,
      'server_rail_folder_toggle',
      async () => {
        for (let c = 0; c < cycles; c++) {
          await folderBtn.click()
          await expandedBtn.waitFor({ state: 'visible', timeout: 5000 })
          await waitTransition()
          await folderBtn.click()
          await collapsedBtn.waitFor({ state: 'visible', timeout: 5000 })
          await waitTransition()
        }
      },
      { beforeRetry: ensureCollapsed },
    )
    scenarioTraces.push(analysis)
  } finally {
    await ensureCollapsed().catch(() => {})
  }
}

export async function runMemberProfileCardProbe({
  page,
  cdp,
  coveredSurfaces,
  scenarioTraces,
  leakProbes,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  sampleCdpMetricsFn = sampleCdpMetrics,
  cycles = 3,
}) {
  const authorBtn = page.locator('[data-testid="community-message-scroller"] [data-message-author-line] button:visible').first()
  if ((await authorBtn.count()) === 0) return

  const resolveAuthorPoint = async () => {
    if (typeof page.evaluate !== 'function') return null
    return page.evaluate(() => {
      const scroller = document.querySelector('[data-testid="community-message-scroller"]')
      if (!scroller) return null
      const sr = scroller.getBoundingClientRect()
      const buttons = Array.from(scroller.querySelectorAll('[data-message-author-line] button'))
      for (const btn of buttons) {
        const b = btn.getBoundingClientRect()
        if (b.width > 4 && b.height > 4 && b.top >= sr.top + 8 && b.bottom <= sr.bottom - 8) {
          return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }
        }
      }
      return null
    })
  }

  let cachedAuthorPoint = null
  const clickAuthor = async () => {
    if (cachedAuthorPoint) {
      await page.mouse.click(cachedAuthorPoint.x, cachedAuthorPoint.y)
    } else {
      await authorBtn.click()
    }
  }

  const profileCard = page.locator('[data-testid="community-profile-card"]').first()

  const closeCard = async () => {
    await page.keyboard.press('Escape')
    const closedByEsc = await profileCard.waitFor({ state: 'hidden', timeout: 2500 }).then(() => true, () => false)
    if (!closedByEsc && (await profileCard.isVisible().catch(() => false))) {
      await page.mouse.click(4, 4)
      await profileCard.waitFor({ state: 'hidden', timeout: 5000 })
    }
    await settleFramesFn(page, 2)
  }

  const ensureCardClosed = async () => {
    if (await profileCard.isVisible().catch(() => false)) {
      await closeCard()
    }
  }

  try {
    await ensureCardClosed()
    cachedAuthorPoint = await resolveAuthorPoint()

    await clickAuthor()
    await profileCard.waitFor({ state: 'visible', timeout: 8000 })
    await settleFramesFn(page, 2)
    await closeCard()

    cachedAuthorPoint = (await resolveAuthorPoint()) ?? cachedAuthorPoint

    coveredSurfaces.add('member_profile_card')
    const { analysis } = await withCdpTraceFn(
      cdp,
      page,
      'member_profile_card',
      async () => {
        for (let c = 0; c < cycles; c++) {
          await clickAuthor()
          await profileCard.waitFor({ state: 'visible', timeout: 8000 })
          await settleFramesFn(page, 3)
          await closeCard()
        }
      },
      { beforeRetry: ensureCardClosed },
    )
    scenarioTraces.push(analysis)

    const profileSamples = []
    for (let c = 1; c <= 4; c++) {
      await clickAuthor()
      await profileCard.waitFor({ state: 'visible', timeout: 8000 })
      await closeCard()
      const m = await sampleCdpMetricsFn(cdp)
      profileSamples.push({ cycle: c, ...m })
    }
    leakProbes.push(
      analyzeNavigationLeak({
        cycleName: 'member_profile_card_open_close',
        samples: profileSamples,
        budget: LEAK_PROBE_STEADY_BUDGET,
      }),
    )
  } finally {
    await ensureCardClosed().catch(() => {})
  }
}

export const MOBILE_VIEWPORT_METRICS = Object.freeze({
  width: 390,
  height: 844,
  deviceScaleFactor: 2,
  mobile: true,
})

export const MOBILE_CPU_THROTTLE_RATE = 4

async function dispatchMobileTouchSwipe(cdp, { x, y, deltaY, steps = 4, stepDelayMs = 16 }) {
  const startX = Math.round(x)
  const startY = Math.round(y)
  // Drag finger downward (+distance) to scroll older history upward (deltaY < 0).
  const fingerDeltaY = -deltaY
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [{ x: startX, y: startY, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
  })
  for (let s = 1; s <= steps; s++) {
    if (stepDelayMs > 0) await new Promise(r => setTimeout(r, stepDelayMs))
    const curY = Math.round(startY + (fingerDeltaY * s) / steps)
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: startX, y: curY, radiusX: 6, radiusY: 6, force: 1, id: 1 }],
    })
  }
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [],
  })
}

export async function runMobileViewportNavigation({
  page,
  cdp,
  baseUrl,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  waitForPaintedFn = waitForPainted,
  settleFramesFn = settleFrames,
  withCdpTraceFn = withAlookCdpTrace,
  touchStepDelayMs = 16,
}) {
  const hasCdpSend = typeof cdp?.send === 'function'
  await page.setViewportSize({ width: MOBILE_VIEWPORT_METRICS.width, height: MOBILE_VIEWPORT_METRICS.height })
  if (hasCdpSend) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...MOBILE_VIEWPORT_METRICS })
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true })
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: MOBILE_CPU_THROTTLE_RATE })
  }
  try {
    await page.goto(`${baseUrl}/c/channels/${dataset.serverA.id}/${dataset.serverA.largeCh}`, { waitUntil: 'domcontentloaded', timeout: 60000 })
    await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
    await settleFramesFn(page, 3)

    const backBtn = page.locator('header button[aria-label="Back"]:visible').first()
    if (await backBtn.count()) {
      const betaMobileRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.betaCh}"]:visible`).first()
      const largeMobileRow = page.locator(`[data-testid="community-channel-row-${dataset.serverA.largeCh}"]:visible`).first()

      await backBtn.click()
      await betaMobileRow.waitFor({ state: 'visible', timeout: 15000 })
      await settleFramesFn(page, 2)
      await betaMobileRow.click()
      await waitForPaintedFn(page, dataset.serverA.betaCh, 5)
      await settleFramesFn(page, 3)
      await backBtn.click()
      await largeMobileRow.waitFor({ state: 'visible', timeout: 15000 })
      await settleFramesFn(page, 2)
      await largeMobileRow.click()
      await waitForPaintedFn(page, dataset.serverA.largeCh, 5)
      await settleFramesFn(page, 3)

      coveredSurfaces.add('mobile_viewport')
      const { analysis } = await withCdpTraceFn(cdp, page, 'mobile_viewport_navigation', async () => {
        const scrollerBox = await page.locator('[data-slot="community-conversation-surface"]:visible [data-testid="community-message-scroller"]').first().boundingBox()
        if (scrollerBox) {
          const midX = scrollerBox.x + scrollerBox.width / 2
          const midY = scrollerBox.y + scrollerBox.height / 2
          if (hasCdpSend) {
            for (let i = 0; i < 4; i++) {
              await dispatchMobileTouchSwipe(cdp, { x: midX, y: midY, deltaY: -240, stepDelayMs: touchStepDelayMs })
              await settleFramesFn(page, 2)
            }
          } else {
            await page.mouse.move(midX, midY)
            for (let i = 0; i < 4; i++) {
              await page.mouse.wheel(0, -240)
              await settleFramesFn(page, 2)
            }
          }
        }
        await backBtn.click()
        await betaMobileRow.waitFor({ state: 'visible', timeout: 15000 })
        await settleFramesFn(page, 2)
        await betaMobileRow.click()
        await waitForPaintedFn(page, dataset.serverA.betaCh, 5)
      })
      scenarioTraces.push(analysis)
      const moreBtn = page.locator('header button[aria-label="More channel options"]:visible').first()
      if (await moreBtn.count()) {
        await moreBtn.click()
        const pinnedItem = page.locator('[role="menuitemcheckbox"]:has-text("Pinned messages"):visible').first()
        if (await pinnedItem.count()) {
          await pinnedItem.click()
          const pinnedDialog = page.locator('[data-channel-pinned-dialog]:visible').first()
          await pinnedDialog.waitFor({ state: 'visible', timeout: 5000 }).catch(() => {})
          await settleFramesFn(page, 2)
          await page.keyboard?.press('Escape')
          await pinnedDialog.waitFor({ state: 'hidden', timeout: 5000 }).catch(() => {})
        } else {
          await page.keyboard?.press('Escape')
        }
      }

      const shareInDialog = page.locator('[data-testid="community-share-in-dialog"]').first()
      if (await shareInDialog.count()) {
        await shareInDialog.waitFor({ state: 'visible', timeout: 5000 })
      }

      // Trace mobile Inbox drawer open/close from the mobile list surface (4x CPU throttled).
      await backBtn.click()
      await betaMobileRow.waitFor({ state: 'visible', timeout: 15000 })
      await settleFramesFn(page, 2)
      await runMobileInboxDrawerProbe({
        page,
        cdp,
        scenarioTraces,
        withCdpTraceFn,
        settleFramesFn,
      })
    }
  } finally {
    if (hasCdpSend) {
      await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {})
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {})
      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {})
    }
    await page.setViewportSize({ width: 1440, height: 900 })
  }
}

export async function runHomeModuleRoutesProbe({
  page, cdp, coveredSurfaces, scenarioTraces,
  settleFramesFn = settleFrames, withCdpTraceFn = withAlookCdpTrace,
}) {
  const presentLinks = []
  for (const href of HOME_MODULE_ROUTE_PATHS) {
    const loc = page.locator(`a[href="${href}"]:visible`).first()
    if (await loc.count()) presentLinks.push({ href, loc })
  }
  if (presentLinks.length < HOME_MODULE_ROUTE_PATHS.length) return

  const BOTS_ROLES_TRIGGER = 'button:has-text("Browse bot roles"):visible'
  const exerciseDialog = async (triggerSelector, dialogSelector, afterOpen, { required = false } = {}) => {
    const trigger = page.locator(triggerSelector).first()
    if (required && typeof trigger.waitFor === 'function') await trigger.waitFor({ state: 'visible', timeout: 8000 })
    if ((await trigger.count()) === 0) {
      if (required) throw new Error(`Expected trigger ${triggerSelector} for ${dialogSelector}`)
      return
    }
    const dialog = page.locator(dialogSelector).first()
    await trigger.click()
    if (typeof dialog.waitFor === 'function') await dialog.waitFor({ state: 'visible', timeout: 8000 })
    await settleFramesFn(page, 2)
    if (afterOpen) await afterOpen()
    if (page.keyboard) await page.keyboard.press('Escape')
    if (typeof dialog.waitFor === 'function') await dialog.waitFor({ state: 'hidden', timeout: 5000 })
    await settleFramesFn(page, 2)
  }

  const clickFirstVisible = async (selector) => {
    const btn = page.locator(selector).first()
    if (await btn.count()) {
      await btn.click()
      await settleFramesFn(page, 2)
    }
  }

  const navigateRoute = async ({ href, loc }) => {
    await loc.click()
    await page.waitForFunction(expected => window.location.pathname === expected, href, { timeout: 15000 })
    await settleFramesFn(page, 2)
    if (href === '/c/me/machines') {
      await exerciseDialog(
        'button[aria-label="How machines work"]:visible',
        '[data-testid="machine-help-gallery"]',
        () => clickFirstVisible('[data-testid="machine-help-gallery"] button:has-text("Next")'),
      )
      await exerciseDialog(
        '[data-testid="community-machine-mobile-sign-in-open"]:visible',
        '[data-testid="community-machine-mobile-sign-in-dialog"]',
      )
    } else if (href === '/c/me/bots') {
      await exerciseDialog(
        BOTS_ROLES_TRIGGER,
        '[data-testid="bot-roles-dialog"]',
        async () => {
          await clickFirstVisible('[data-testid="bot-roles-dialog"] button[aria-label="Next role"]')
          if (typeof page.mouse?.move === 'function') {
            await page.mouse.move(480, 320)
            await settleFramesFn(page, 2)
          }
        },
        { required: true },
      )
    }
  }

  const ts = '2026-01-01T00:00:00.000Z'
  const healthyRuntime = { id: 'claude', status: 'healthy' }
  const fallbackMachine = {
    id: 'perf-roles-machine', hostname: 'perf-roles-host', displayName: 'Perf Roles Host',
    platform: 'darwin', arch: 'arm64', osRelease: '24.0', daemonVersion: CURRENT_DAEMON_VERSION,
    lastSeenAt: null, status: 'online', availableRuntimes: [healthyRuntime], createdAt: ts, updatedAt: ts,
  }
  const hasHealthyOnlineMachine = (list) => list.some(
    (m) => m?.status === 'online'
      && Array.isArray(m.availableRuntimes)
      && m.availableRuntimes.some((rt) => (
        typeof rt === 'string'
          ? (rt !== 'codex' && rt !== 'antigravity')
          : (rt?.status !== 'unhealthy' && rt?.id !== 'codex' && rt?.id !== 'antigravity')
      )),
  )
  const isEmptyBotsOverrideUrl = (url) =>
    url.pathname === '/api/community/bots' || url.pathname === '/api/community/machines'
  const emptyBotsHandler = async (route) => {
    if (route.request?.().method?.() !== 'GET') return route.continue()
    const response = await route.fetch()
    if (!response.ok()) return route.fulfill({ response })
    const body = await response.json()
    const pathname = new URL(route.request().url()).pathname
    if (pathname === '/api/community/bots') return route.fulfill({ response, json: { ...body, bots: [] } })
    const rawMachines = Array.isArray(body?.machines) && body.machines.length > 0
      ? body.machines
      : [fallbackMachine]
    const machines = hasHealthyOnlineMachine(rawMachines)
      ? rawMachines
      : rawMachines.map((m, i) => (
          i === 0 ? { ...m, status: 'online', availableRuntimes: [healthyRuntime] } : m
        ))
    return route.fulfill({ response, json: { ...body, machines } })
  }
  const routed = typeof page.route === 'function'
  if (routed) await page.route(isEmptyBotsOverrideUrl, emptyBotsHandler)
  try {
    if (routed && typeof page.goto === 'function' && typeof page.url === 'function') {
      await page.goto(new URL('/c/me/bots', page.url()).href, { waitUntil: 'domcontentloaded' })
      await page.locator(BOTS_ROLES_TRIGGER).first().waitFor({ state: 'visible', timeout: 15000 })
      await presentLinks[0].loc.waitFor({ state: 'visible', timeout: 15000 })
    }
    for (const item of presentLinks) await navigateRoute(item)
    coveredSurfaces.add('home_module_routes')
    const { analysis } = await withCdpTraceFn(cdp, page, 'home_module_routes', async () => {
      for (const item of presentLinks) await navigateRoute(item)
    })
    scenarioTraces.push(analysis)
  } finally {
    if (routed && typeof page.unroute === 'function') await page.unroute(isEmptyBotsOverrideUrl, emptyBotsHandler)
  }

  const devicesTab = page.locator('[data-testid="privacy-tab-devices"]:visible').first()
  if ((await devicesTab.count()) > 0) {
    await devicesTab.click()
    await settleFramesFn(page, 2)
    const helpTriggerSel = 'button[aria-label="How device protection works"]:visible'
    const helpDialogSel = '[data-testid="device-protection-help-dialog"]'
    if ((await page.locator(helpTriggerSel).first().count()) > 0) {
      await exerciseDialog(helpTriggerSel, helpDialogSel)
      coveredSurfaces.add('device_protection_help_dialog')
      const { analysis: helpAnalysis } = await withCdpTraceFn(cdp, page, 'device_protection_help_dialog', () =>
        exerciseDialog(helpTriggerSel, helpDialogSel),
      )
      scenarioTraces.push(helpAnalysis)
    }
  }

  const triggersTab = page.locator('[data-testid="privacy-tab-triggers"]:visible').first()
  if ((await triggersTab.count()) > 0) {
    await triggersTab.click()
    await settleFramesFn(page, 2)
    const triggerSel = '[data-testid="local-triggers-info-trigger"]:visible'
    const popoverSel = '[data-testid="local-triggers-info-popover"]'
    if ((await page.locator(triggerSel).first().count()) > 0) {
      await exerciseDialog(triggerSel, popoverSel)
      coveredSurfaces.add('local_triggers_info_popover')
      const { analysis: popoverAnalysis } = await withCdpTraceFn(cdp, page, 'local_triggers_info_popover', () =>
        exerciseDialog(triggerSel, popoverSel),
      )
      scenarioTraces.push(popoverAnalysis)
    }
  }
}
