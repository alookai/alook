import { analyzeListScaling, analyzeNavigationLeak } from '../lib.mjs'
import { LEAK_PROBE_STEADY_BUDGET } from '../config.mjs'
import {
  connectWorkMockDaemon,
  pairPerfWorkMachine,
  runHeavyWorkTurnExpandAndScrollProbe,
  runWorkThreadsStreamingBurstProbe,
  seedHeavyWorkTurn,
  waitForMachineStatus,
} from './work-threads-stream-probe.mjs'

const PERF_PROJECT_COUNT = 30
const PERF_NARROW_COUNT = 5
const PERF_BROAD_PER_PROJECT = 4
const PERF_ARCHIVED_COUNT = 30
const PERF_NARROW_FILTER_QUERY = 'PerfNarrow'
const PERF_BROAD_FILTER_QUERY = 'PerfBroad'
const PERF_SEED_BATCH_SIZE = 10

const WT1_TITLE = 'PerfCheck Thread A Heavy'
const WT2_TITLE = 'PerfCheck Thread B Stream'
const WT_WORKING_TITLE = 'PerfCheck Working Active'

async function runBatched(items, batchSize, worker) {
  const results = []
  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize)
    const settled = await Promise.all(chunk.map(worker))
    results.push(...settled)
  }
  return results
}

function defaultBrowserApiRequest(page) {
  return async (method, pathname, body) => {
    if (typeof page.evaluate !== 'function') {
      throw new Error(`[work-threads-probe] Cannot execute ${method} ${pathname} without apiRequestFn or page.evaluate`)
    }
    const res = await page.evaluate(async ({ m, p, b }) => {
      const response = await fetch(p, {
        method: m,
        credentials: 'include',
        headers: b !== undefined ? { 'content-type': 'application/json' } : undefined,
        body: b !== undefined ? JSON.stringify(b) : undefined,
      })
      const text = await response.text()
      let data = null
      try { data = text ? JSON.parse(text) : null } catch { data = text }
      return { ok: response.ok, status: response.status, data }
    }, { m: method, p: pathname, b: body })
    if (!res?.ok) {
      throw new Error(`[work-threads-probe] ${method} ${pathname} failed (${res?.status}): ${JSON.stringify(res?.data)}`)
    }
    return res.data
  }
}

export async function scrollVirtualSidebarTop(page, settleFramesFn = null) {
  if (typeof page.evaluate === 'function') {
    await page.evaluate(() => {
      const vp = document.querySelector('[data-testid="work-threads-sidebar-scroll"]')
        ?? document.querySelector('[data-testid="work-threads-sidebar"] [data-slot="scroll-area-viewport"]')
        ?? document.querySelector('[data-testid="work-threads-sidebar"]')
      if (vp) {
        vp.scrollTop = 0
        vp.dispatchEvent(new Event('scroll'))
      }
    })
  }
  if (typeof settleFramesFn === 'function') await settleFramesFn(page, 2)
}

export async function scrollVirtualSidebarTo(page, locator, { label = 'sidebar target', settleFramesFn = null } = {}) {
  const readAndScroll = async (nextTop) => {
    if (typeof page.evaluate !== 'function') return { scrollTop: 0, scrollHeight: 0, clientHeight: 0 }
    return page.evaluate((top) => {
      const vp = document.querySelector('[data-testid="work-threads-sidebar-scroll"]')
        ?? document.querySelector('[data-testid="work-threads-sidebar"] [data-slot="scroll-area-viewport"]')
        ?? document.querySelector('[data-testid="work-threads-sidebar"]')
      if (!vp) return null
      if (typeof top === 'number') {
        vp.scrollTop = top
        vp.dispatchEvent(new Event('scroll'))
      }
      return {
        scrollTop: vp.scrollTop,
        scrollHeight: vp.scrollHeight,
        clientHeight: vp.clientHeight,
      }
    }, nextTop)
  }

  if ((await locator.count()) > 0) {
    if (typeof locator.scrollIntoViewIfNeeded === 'function') {
      await locator.scrollIntoViewIfNeeded().catch(() => {})
    }
    return locator
  }

  const start = await readAndScroll(0)
  if (!start) {
    throw new Error(`[work-threads-probe] Virtualized sidebar viewport missing while locating ${label}`)
  }
  if (typeof settleFramesFn === 'function') await settleFramesFn(page, 2)
  if ((await locator.count()) > 0) {
    if (typeof locator.scrollIntoViewIfNeeded === 'function') {
      await locator.scrollIntoViewIfNeeded().catch(() => {})
    }
    return locator
  }

  const step = Math.max(160, Math.floor((start.clientHeight || 400) * 0.65))
  let latest = start
  let maxScroll = Math.max(0, (start.scrollHeight || 0) - (start.clientHeight || 0))
  let pos = step
  const maxIterations = 200
  for (let i = 0; i < maxIterations; i++) {
    const clamped = Math.min(pos, maxScroll)
    const next = await readAndScroll(clamped)
    if (next) {
      latest = next
      maxScroll = Math.max(maxScroll, Math.max(0, (next.scrollHeight || 0) - (next.clientHeight || 0)))
    }
    if (typeof settleFramesFn === 'function') await settleFramesFn(page, 2)
    if ((await locator.count()) > 0) {
      if (typeof locator.scrollIntoViewIfNeeded === 'function') {
        await locator.scrollIntoViewIfNeeded().catch(() => {})
      }
      return locator
    }
    const postSettle = await readAndScroll(undefined)
    if (postSettle) {
      latest = postSettle
      maxScroll = Math.max(maxScroll, Math.max(0, (postSettle.scrollHeight || 0) - (postSettle.clientHeight || 0)))
    }
    if (clamped >= maxScroll) break
    pos = clamped + step
  }

  throw new Error(`[work-threads-probe] Failed to locate ${label} in virtualized sidebar (scrollHeight=${latest.scrollHeight}, clientHeight=${latest.clientHeight})`)
}

async function waitForThreadsSidebarReady(page, settleFramesFn) {
  await page.waitForFunction(() => window.location.pathname.startsWith('/c/me/threads'), undefined, { timeout: 15000 })
  const sidebar = page.locator('[data-testid="work-threads-sidebar"]').first()
  await sidebar.waitFor({ state: 'visible', timeout: 15000 })
  const anyRow = page.locator('[data-testid="work-threads-sidebar"] [data-slot="work-thread-row"]').first()
  await anyRow.waitFor({ state: 'visible', timeout: 15000 })
  await settleFramesFn(page, 2)
}

async function exerciseSidebarDragHover(page, channelId, settleFramesFn) {
  if (typeof page.evaluate !== 'function' || !channelId) return
  await page.evaluate((cid) => {
    const row = document.querySelector(`[data-testid="work-thread-row-${cid}"]`)
    if (!row) return
    const draggable = row.closest('[draggable="true"]') ?? row
    const dt = typeof DataTransfer === 'function' ? new DataTransfer() : null
    const startRect = draggable.getBoundingClientRect()
    const makeEvt = (type, x, y) => new DragEvent(type, {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
      ...(dt ? { dataTransfer: dt } : {}),
    })
    draggable.dispatchEvent(makeEvt('dragstart', startRect.left + 20, startRect.top + startRect.height / 2))

    const targets = Array.from(
      document.querySelectorAll('[data-testid="work-threads-sidebar"] [data-drop-zone], [data-testid="work-threads-sidebar"] [data-slot="work-thread-row"]'),
    ).slice(0, 6)
    for (const target of targets) {
      if (target === row || target === draggable) continue
      const r = target.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      const cx = Math.round(r.left + r.width / 2)
      const cy = Math.round(r.top + r.height / 2)
      target.dispatchEvent(makeEvt('dragenter', cx, cy))
      target.dispatchEvent(makeEvt('dragover', cx, cy))
    }
    draggable.dispatchEvent(makeEvt('dragend', startRect.left + 20, startRect.top + startRect.height / 2))
  }, channelId)
  await settleFramesFn(page, 2)
}

export async function seedWorkThreads(
  owner,
  {
    machineId = null,
    root = null,
    pairWorkMachineFn = pairPerfWorkMachine,
    connectMachineWsFn = connectWorkMockDaemon,
    offlinePollTimeoutMs = 10000,
    offlinePollIntervalMs = 200,
  } = {},
) {
  const existing = await owner.req('GET', '/api/work/threads?includeArchived=1')
  const projects = [...(existing.projects ?? [])]
  const threads = [...(existing.threads ?? [])]

  let resolvedMachineId = machineId
  if (!resolvedMachineId) {
    const machinesRes = await owner.req('GET', '/api/community/machines?view=list').catch(() => ({ machines: [] }))
    resolvedMachineId = machinesRes?.machines?.[0]?.id ?? null
  }

  let workMachineId = null
  let workMachineCredential = null
  const canConnectLiveDaemon = Boolean(root && owner?.baseUrl) || pairWorkMachineFn !== pairPerfWorkMachine
  if (canConnectLiveDaemon) {
    const paired = await pairWorkMachineFn(owner, resolvedMachineId)
    workMachineId = paired.machineId
    workMachineCredential = paired.credential
    if (!resolvedMachineId) resolvedMachineId = workMachineId
  }

  const projectSpecs = Array.from({ length: PERF_PROJECT_COUNT }, (_, idx) => {
    const num = String(idx + 1).padStart(2, '0')
    return {
      name: `PerfProject ${num}`,
      cwd: `~/perf-work/project-${num}`,
    }
  })

  if (resolvedMachineId) {
    const missingProjects = projectSpecs.filter(spec => !projects.some(p => p.name === spec.name))
    if (missingProjects.length > 0) {
      const createdProjects = await runBatched(missingProjects, PERF_SEED_BATCH_SIZE, spec =>
        owner.req('POST', '/api/work/projects', {
          machineId: resolvedMachineId,
          name: spec.name,
          cwd: spec.cwd,
        }),
      )
      for (const res of createdProjects) {
        if (res?.project) projects.push(res.project)
      }
    }
  }

  const perfProjects = projectSpecs
    .map(spec => projects.find(p => p.name === spec.name))
    .filter(Boolean)

  const liveThreadMachineId = workMachineId ?? resolvedMachineId
  const neededThreads = [
    { title: WT1_TITLE, runtime: 'claude', projectId: null, machineId: liveThreadMachineId, pinned: true, requireWorkMachine: true },
    { title: WT2_TITLE, runtime: 'codex', projectId: null, machineId: liveThreadMachineId, requireWorkMachine: true },
    { title: WT_WORKING_TITLE, runtime: 'claude', projectId: null, machineId: liveThreadMachineId, requireWorkMachine: true },
  ]

  for (let i = 1; i <= PERF_NARROW_COUNT; i++) {
    const num = String(i).padStart(2, '0')
    const project = perfProjects[(i - 1) % perfProjects.length] ?? null
    neededThreads.push({
      title: `${PERF_NARROW_FILTER_QUERY} ${num}`,
      runtime: i % 2 === 0 ? 'codex' : 'claude',
      projectId: project?.id ?? null,
    })
  }

  const totalBroad = PERF_PROJECT_COUNT * PERF_BROAD_PER_PROJECT
  if (perfProjects.length === PERF_PROJECT_COUNT) {
    let broadIdx = 0
    for (let p = 0; p < perfProjects.length; p++) {
      const project = perfProjects[p]
      for (let i = 1; i <= PERF_BROAD_PER_PROJECT; i++) {
        broadIdx += 1
        const num = String(broadIdx).padStart(3, '0')
        neededThreads.push({
          title: `${PERF_BROAD_FILTER_QUERY} ${num}`,
          runtime: broadIdx % 2 === 0 ? 'claude' : 'codex',
          projectId: project.id,
        })
      }
    }
  } else {
    for (let i = 1; i <= totalBroad; i++) {
      const num = String(i).padStart(3, '0')
      neededThreads.push({
        title: `${PERF_BROAD_FILTER_QUERY} ${num}`,
        runtime: i % 2 === 0 ? 'claude' : 'codex',
        projectId: null,
      })
    }
  }

  for (let i = 1; i <= PERF_ARCHIVED_COUNT; i++) {
    const num = String(i).padStart(2, '0')
    neededThreads.push({
      title: `PerfArch ${num}`,
      runtime: i % 2 === 0 ? 'codex' : 'claude',
      projectId: null,
      archived: true,
    })
  }

  const existingByTitle = new Map(threads.map(t => [t.title, t]))
  if (workMachineId) {
    for (const spec of neededThreads) {
      if (!spec.requireWorkMachine) continue
      const current = existingByTitle.get(spec.title)
      if (current && current.machineId !== workMachineId) {
        await owner.req('DELETE', `/api/work/threads/${current.channelId}`).catch(() => {})
        existingByTitle.delete(spec.title)
      }
    }
  }

  const missingThreads = neededThreads.filter(spec => !existingByTitle.has(spec.title))
  if (missingThreads.length > 0) {
    const created = await runBatched(missingThreads, PERF_SEED_BATCH_SIZE, spec =>
      owner.req('POST', '/api/work/threads', {
        title: spec.title,
        runtime: spec.runtime,
        ...(spec.projectId ? { projectId: spec.projectId } : {}),
        ...(!spec.projectId && spec.machineId ? { machineId: spec.machineId } : {}),
      }),
    )
    for (const res of created) {
      if (res?.thread) {
        threads.push(res.thread)
        existingByTitle.set(res.thread.title, res.thread)
      }
    }
  }

  const patchSpecs = neededThreads
    .map(spec => ({ spec, thread: existingByTitle.get(spec.title) }))
    .filter(({ spec, thread }) => (
      thread
      && ((spec.pinned && !thread.pinnedAt) || (spec.archived && !thread.archivedAt))
    ))
  if (patchSpecs.length > 0) {
    const patched = await runBatched(patchSpecs, PERF_SEED_BATCH_SIZE, ({ spec, thread }) =>
      owner.req('PATCH', `/api/work/threads/${thread.channelId}`, {
        ...(spec.pinned ? { pinned: true } : {}),
        ...(spec.archived ? { archived: true } : {}),
      }),
    )
    for (const res of patched) {
      if (res?.thread) existingByTitle.set(res.thread.title, res.thread)
    }
  }

  const wt1 = existingByTitle.get(WT1_TITLE) ?? threads[0] ?? null
  const wt2 = existingByTitle.get(WT2_TITLE) ?? threads[1] ?? null
  const wtWorking = existingByTitle.get(WT_WORKING_TITLE) ?? null

  let heavyTurnSeeded = false
  if (workMachineId && workMachineCredential && wt1?.channelId) {
    const daemon = await connectMachineWsFn({
      baseUrl: owner.baseUrl,
      root,
      machineId: workMachineId,
      credential: workMachineCredential,
      waitOnlineFn: async (mid) => {
        const res = await owner.req('GET', '/api/community/machines?view=list').catch(() => ({ machines: [] }))
        return (res?.machines ?? []).some(m => m.id === mid && m.status === 'online')
      },
    })
    let seedErr = null
    try {
      const seedResult = await seedHeavyWorkTurn({ owner, daemon, channelId: wt1.channelId })
      heavyTurnSeeded = Boolean(seedResult.seeded || seedResult.alreadyPresent)
    } catch (err) {
      seedErr = err
      throw err
    } finally {
      await daemon.close()
      const wentOffline = await waitForMachineStatus({
        fetchMachinesFn: () => owner.req('GET', '/api/community/machines?view=list'),
        machineId: workMachineId,
        expectedStatus: 'offline',
        timeoutMs: offlinePollTimeoutMs,
        intervalMs: offlinePollIntervalMs,
      })
      if (!wentOffline && !seedErr) {
        throw new Error(`[work-threads-probe] Machine ${workMachineId} did not return to offline within ${offlinePollTimeoutMs}ms after seeding`)
      }
    }
  }

  const narrowItemCount = neededThreads.filter(s => s.title.includes(PERF_NARROW_FILTER_QUERY)).length
  const broadItemCount = neededThreads.filter(s => s.title.includes(PERF_BROAD_FILTER_QUERY)).length
  const archivedCount = neededThreads.filter(s => s.archived).length

  return {
    wt1: wt1?.channelId ?? null,
    wt2: wt2?.channelId ?? null,
    wtWorking: wtWorking?.channelId ?? null,
    workMachineId,
    workMachineCredential,
    heavyTurnSeeded,
    projectCount: perfProjects.length,
    narrowFilterQuery: PERF_NARROW_FILTER_QUERY,
    broadFilterQuery: PERF_BROAD_FILTER_QUERY,
    narrowItemCount,
    broadItemCount,
    smallFilterQuery: PERF_NARROW_FILTER_QUERY,
    smallItemCount: narrowItemCount,
    totalItemCount: neededThreads.length,
    archivedCount,
  }
}

export async function runWorkThreadsProbe({
  page,
  cdp,
  baseUrl = null,
  root = null,
  dataset,
  coveredSurfaces,
  scenarioTraces,
  scalingProbes = [],
  leakProbes = [],
  settleFramesFn,
  withCdpTraceFn,
  sampleCdpMetricsFn = null,
  connectMachineWsFn = connectWorkMockDaemon,
  apiRequestFn = null,
  streamFrameIntervalMs,
  offlinePollTimeoutMs = 10000,
  offlinePollIntervalMs = 200,
}) {
  const threadsRailBtn = page.locator('[data-testid="community-server-rail-threads"]').first()
  if (!(await threadsRailBtn.count())) return

  const wt = dataset?.workThreads ?? {}
  const wt1Id = wt.wt1 ?? null
  const wt2Id = wt.wt2 ?? null
  const wtWorkingId = wt.wtWorking ?? null
  const dm1Id = dataset?.dm1 ?? null
  if (!wt1Id || !wt2Id) {
    throw new Error('[work-threads-probe] dataset.workThreads must provide wt1 and wt2')
  }

  const narrowFilterQuery = wt.narrowFilterQuery ?? wt.smallFilterQuery ?? PERF_NARROW_FILTER_QUERY
  const broadFilterQuery = wt.broadFilterQuery ?? PERF_BROAD_FILTER_QUERY
  const narrowItemCount = Number(wt.narrowItemCount ?? wt.smallItemCount ?? PERF_NARROW_COUNT)
  const broadItemCount = Number(wt.broadItemCount ?? PERF_PROJECT_COUNT * PERF_BROAD_PER_PROJECT)

  const homeRailBtn = page.locator('[data-testid="community-home-button"]').first()
  const addProjectBtn = page.locator('[data-testid="work-add-project-button"]').first()
  const filterInput = page.locator('[data-testid="work-threads-filter-input"]').first()
  const archivedToggle = page.locator('[data-testid="work-archived-toggle"]').first()
  const runtimeTrigger = page.locator('[data-testid="work-runtime-trigger"]').first()
  const runtimePopover = page.locator('[data-testid="work-runtime-popover"]').first()
  const effortSubTrigger = page.locator('[data-testid="work-effort-sub-trigger"]').first()
  const wt1Row = page.locator(`[data-testid="work-pinned-row-${wt1Id}"]`).first()
  const wt2Row = page.locator(`[data-testid="work-thread-row-${wt2Id}"]`).first()
  const apiRequest = apiRequestFn ?? defaultBrowserApiRequest(page)

  const openAndEscapeRuntimeMenu = async () => {
    if ((await runtimeTrigger.count()) === 0) {
      throw new Error('[work-threads-probe] Missing work-runtime-trigger')
    }
    const enabled = typeof runtimeTrigger.isEnabled === 'function' ? await runtimeTrigger.isEnabled().catch(() => true) : true
    if (!enabled) {
      throw new Error('[work-threads-probe] work-runtime-trigger is unexpectedly disabled on idle thread')
    }
    await runtimeTrigger.click()
    await runtimePopover.waitFor({ state: 'visible', timeout: 10000 })
    await settleFramesFn(page, 2)
    if ((await effortSubTrigger.count()) > 0) {
      await effortSubTrigger.click()
      await settleFramesFn(page, 2)
    }
    await page.keyboard.press('Escape')
    await settleFramesFn(page, 2)
    if (typeof runtimePopover.isVisible === 'function' && (await runtimePopover.isVisible().catch(() => false))) {
      await page.keyboard.press('Escape')
      await settleFramesFn(page, 2)
    }
  }

  let daemon = null
  let workingTurnId = null
  const finishWorkingTurn = async () => {
    if (!daemon || !wtWorkingId || !workingTurnId) return
    const tid = workingTurnId
    workingTurnId = null
    try {
      daemon.sendFrame({
        type: 'work:turn_done',
        channelId: wtWorkingId,
        turnId: tid,
        status: 'completed',
        blocks: [{ kind: 'text', text: 'Working shelf benchmark thread finished.' }],
        finalText: 'Working shelf benchmark thread finished.',
        resolvedModel: 'claude-sonnet-4-6',
      })
    } catch {}
  }

  try {
    if (wt.workMachineId && wt.workMachineCredential && (root || connectMachineWsFn !== connectWorkMockDaemon)) {
      daemon = await connectMachineWsFn({
        baseUrl,
        root,
        machineId: wt.workMachineId,
        credential: wt.workMachineCredential,
        waitOnlineFn: async (mid) => {
          const res = await apiRequest('GET', '/api/community/machines?view=list').catch(() => ({ machines: [] }))
          return (res?.machines ?? []).some(m => m.id === mid && m.status === 'online')
        },
      })
      if (wtWorkingId) {
        const workSendPromise = daemon.waitForWorkSend(wtWorkingId, 15000)
        const sendRes = await apiRequest('POST', `/api/work/threads/${wtWorkingId}/send`, {
          content: 'Keep Working shelf active for sidebar probe.',
        })
        const workSend = await workSendPromise
        workingTurnId = workSend?.turnId ?? sendRes?.turnId ?? null
        if (workingTurnId) {
          daemon.sendFrame({
            type: 'work:session',
            channelId: wtWorkingId,
            turnId: workingTurnId,
            sessionPhase: 'running',
            resolvedModel: 'claude-sonnet-4-6',
          })
          daemon.sendFrame({
            type: 'work:stream',
            channelId: wtWorkingId,
            turnId: workingTurnId,
            streamSeq: 0,
            patch: { op: 'text_delta', blockIndex: 0, text: 'Active background turn running for Working shelf probe.' },
          })
        }
      }
    }

    const runSteps = async () => {
      await threadsRailBtn.click()
      await waitForThreadsSidebarReady(page, settleFramesFn)

      await scrollVirtualSidebarTop(page, settleFramesFn)
      await scrollVirtualSidebarTo(page, wt1Row, { label: `work-pinned-row-${wt1Id}`, settleFramesFn })
      await wt1Row.click()
      await page.waitForFunction(id => window.location.pathname === `/c/me/threads/${id}`, wt1Id, { timeout: 15000 })
      await settleFramesFn(page, 2)

      if ((await filterInput.count()) === 0) {
        throw new Error('[work-threads-probe] Missing work-threads-filter-input')
      }
      await filterInput.click()
      if (typeof page.keyboard?.type === 'function') {
        await page.keyboard.type(narrowFilterQuery, { delay: 8 })
      } else if (typeof filterInput.fill === 'function') {
        await filterInput.fill(narrowFilterQuery)
      }
      await settleFramesFn(page, 2)
      if (typeof filterInput.fill === 'function') {
        await filterInput.fill('')
      }
      await settleFramesFn(page, 2)

      await scrollVirtualSidebarTo(page, archivedToggle, { label: 'work-archived-toggle', settleFramesFn })
      await archivedToggle.click()
      await settleFramesFn(page, 2)
      await archivedToggle.click()
      await settleFramesFn(page, 2)

      await scrollVirtualSidebarTop(page, settleFramesFn)
      await scrollVirtualSidebarTo(page, addProjectBtn, { label: 'work-add-project-button', settleFramesFn })
      const dialog = page.locator('[role="dialog"]').first()
      await addProjectBtn.click()
      await dialog.waitFor({ state: 'visible', timeout: 10000 })
      await settleFramesFn(page, 2)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden', timeout: 10000 })
      await settleFramesFn(page, 2)

      await openAndEscapeRuntimeMenu()

      await scrollVirtualSidebarTo(page, wt2Row, { label: `work-thread-row-${wt2Id}`, settleFramesFn })
      await exerciseSidebarDragHover(page, wt2Id, settleFramesFn)
      await wt2Row.click()
      await page.waitForFunction(id => window.location.pathname === `/c/me/threads/${id}`, wt2Id, { timeout: 15000 })
      await settleFramesFn(page, 2)

      await scrollVirtualSidebarTop(page, settleFramesFn)
      await scrollVirtualSidebarTo(page, wt1Row, { label: `work-pinned-row-${wt1Id}`, settleFramesFn })
      await wt1Row.click()
      await page.waitForFunction(id => window.location.pathname === `/c/me/threads/${id}`, wt1Id, { timeout: 15000 })
      await settleFramesFn(page, 2)

      await scrollVirtualSidebarTo(page, wt2Row, { label: `work-thread-row-${wt2Id}`, settleFramesFn })
      await wt2Row.click()
      await page.waitForFunction(id => window.location.pathname === `/c/me/threads/${id}`, wt2Id, { timeout: 15000 })
      await settleFramesFn(page, 2)

      await scrollVirtualSidebarTop(page, settleFramesFn)
      await scrollVirtualSidebarTo(page, wt1Row, { label: `work-pinned-row-${wt1Id}`, settleFramesFn })
      await wt1Row.click()
      await page.waitForFunction(id => window.location.pathname === `/c/me/threads/${id}`, wt1Id, { timeout: 15000 })
      await settleFramesFn(page, 2)
    }

    // Warm /c/me/threads, filter bar, archived toggle, dialogs, runtime dropdowns, drag-hover, and dual switching before tracing
    await runSteps()
    if ((await homeRailBtn.count()) === 0) {
      throw new Error('[work-threads-probe] Missing ServerRail Home button')
    }
    await homeRailBtn.click()
    await settleFramesFn(page, 2)

    coveredSurfaces.add('work_threads')
    const { analysis } = await withCdpTraceFn(cdp, page, 'work_threads', runSteps)
    scenarioTraces.push(analysis)

    // P0-1a: Heavy persisted workTurn 2-tier tool-call expand & heavy WorkTurnBlocks scroll (CLS === 0)
    if (wt.heavyTurnSeeded) {
      await runHeavyWorkTurnExpandAndScrollProbe({
        page,
        cdp,
        wt1Id,
        settleFramesFn,
        withCdpTraceFn,
        scenarioTraces,
      })
    }

    // P0-1b: Live 60fps streaming burst + WorkPendingInputCard + WorkQueuedPromptsStrip on wt2
    if (daemon) {
      await scrollVirtualSidebarTo(page, wt2Row, { label: `work-thread-row-${wt2Id}`, settleFramesFn })
      await wt2Row.click()
      await page.waitForFunction(id => window.location.pathname === `/c/me/threads/${id}`, wt2Id, { timeout: 15000 })
      await settleFramesFn(page, 2)

      await runWorkThreadsStreamingBurstProbe({
        page,
        cdp,
        daemon,
        wt2Id,
        apiRequestFn: apiRequest,
        settleFramesFn,
        withCdpTraceFn,
        scenarioTraces,
        ...(streamFrameIntervalMs !== undefined ? { frameIntervalMs: streamFrameIntervalMs } : {}),
      })

      await finishWorkingTurn()
      await settleFramesFn(page, 2)
    }

    // P0-2: O(1) sidebar scaling probe — narrow (~5 items) vs broad (100+ force-expanded matching items)
    if (
      typeof page.evaluate === 'function'
      && broadItemCount - narrowItemCount >= 100
      && typeof filterInput.fill === 'function'
    ) {
      const readSidebarSnap = () => page.evaluate(() => ({
        domNodes: document.getElementsByTagName('*').length,
        mountedRows: document.querySelectorAll('[data-testid="work-threads-sidebar"] [data-slot="work-thread-row"]').length,
      }))
      await filterInput.fill(narrowFilterQuery)
      await settleFramesFn(page, 3)
      const smallSnap = await readSidebarSnap()

      await filterInput.fill(broadFilterQuery)
      await settleFramesFn(page, 3)
      const largeSnap = await readSidebarSnap()

      await filterInput.fill('')
      await settleFramesFn(page, 3)

      if (smallSnap.mountedRows <= 0 || largeSnap.mountedRows <= 0) {
        throw new Error(`[work-threads-probe] Sidebar scaling probe saw empty rows (small=${smallSnap.mountedRows}, large=${largeSnap.mountedRows})`)
      }

      scalingProbes.push(
        analyzeListScaling({
          surface: 'work_threads_sidebar',
          smallItems: narrowItemCount,
          smallDomNodes: smallSnap.domNodes,
          smallMountedRows: smallSnap.mountedRows,
          largeItems: broadItemCount,
          largeDomNodes: largeSnap.domNodes,
          largeMountedRows: largeSnap.mountedRows,
        }),
      )
    }

    // P1-1: 4-cycle navigation leak probe with REAL DM route unmount: wt1 -> wt2 -> /c/me/:dm1 -> wt1
    if (typeof sampleCdpMetricsFn === 'function') {
      if (!dm1Id) {
        throw new Error('[work-threads-probe] dataset.dm1 is required for real DM unmount in work_thread_switch leak probe')
      }
      const dm1Row = page.locator(`[data-testid="community-dm-row-${dm1Id}"]`).first()
      const samples = []
      for (let c = 1; c <= 4; c++) {
        await scrollVirtualSidebarTop(page, settleFramesFn)
        await scrollVirtualSidebarTo(page, wt1Row, { label: `work-pinned-row-${wt1Id}`, settleFramesFn })
        await wt1Row.click()
        await page.waitForFunction(id => window.location.pathname === `/c/me/threads/${id}`, wt1Id, { timeout: 15000 })
        await settleFramesFn(page, 2)

        await scrollVirtualSidebarTo(page, wt2Row, { label: `work-thread-row-${wt2Id}`, settleFramesFn })
        await wt2Row.click()
        await page.waitForFunction(id => window.location.pathname === `/c/me/threads/${id}`, wt2Id, { timeout: 15000 })
        await settleFramesFn(page, 2)

        await homeRailBtn.click()
        await dm1Row.waitFor({ state: 'visible', timeout: 15000 })
        await dm1Row.click()
        await page.waitForFunction(id => window.location.pathname === `/c/me/${id}`, dm1Id, { timeout: 15000 })
        await settleFramesFn(page, 2)

        await threadsRailBtn.click()
        await waitForThreadsSidebarReady(page, settleFramesFn)
        await scrollVirtualSidebarTop(page, settleFramesFn)
        await scrollVirtualSidebarTo(page, wt1Row, { label: `work-pinned-row-${wt1Id}`, settleFramesFn })
        await wt1Row.click()
        await page.waitForFunction(id => window.location.pathname === `/c/me/threads/${id}`, wt1Id, { timeout: 15000 })
        await settleFramesFn(page, 2)

        const m = await sampleCdpMetricsFn(cdp)
        samples.push({ cycle: c, ...m })
      }
      leakProbes.push(
        analyzeNavigationLeak({
          cycleName: 'work_thread_switch',
          samples,
          budget: LEAK_PROBE_STEADY_BUDGET,
        }),
      )
    }

    // Mobile 390x844 viewport probe for /c/me/threads/:id with horizontal overflow check and virtualized back navigation
    if (
      baseUrl
      && typeof page.setViewportSize === 'function'
      && typeof page.goto === 'function'
    ) {
      await page.setViewportSize({ width: 390, height: 844 })
      try {
        await page.goto(`${baseUrl}/c/me/threads/${wt1Id}`, { waitUntil: 'domcontentloaded', timeout: 60000 })
        const backBtn = page.locator('header button[aria-label="Back to threads"]:visible').first()
        await backBtn.waitFor({ state: 'visible', timeout: 15000 })
        if ((await backBtn.count()) === 0) {
          throw new Error('[work-threads-probe] Mobile Back to threads button missing')
        }
        await settleFramesFn(page, 3)

        const overflow = typeof page.evaluate === 'function'
          ? await page.evaluate(() => ({
              scrollWidth: document.documentElement.scrollWidth,
              innerWidth: window.innerWidth,
            }))
          : { scrollWidth: 390, innerWidth: 390 }

        const sidebarLoc = page.locator('[data-testid="work-threads-sidebar"]:visible').first()
        const mobileAnyRow = page.locator('[data-testid="work-threads-sidebar"]:visible [data-slot="work-thread-row"]').first()
        const targetMobileRow = page.locator(`[data-testid="work-thread-row-${wt2Id}"]:visible`).first()
        const returnMobileRow = page.locator(`[data-testid="work-pinned-row-${wt1Id}"]:visible`).first()

        // Warm mobile back navigation before tracing
        await backBtn.click()
        await sidebarLoc.waitFor({ state: 'visible', timeout: 15000 })
        await mobileAnyRow.waitFor({ state: 'visible', timeout: 15000 })
        await settleFramesFn(page, 2)
        await scrollVirtualSidebarTop(page, settleFramesFn)
        await scrollVirtualSidebarTo(page, returnMobileRow, { label: `mobile work-pinned-row-${wt1Id}`, settleFramesFn })
        await returnMobileRow.click()
        await backBtn.waitFor({ state: 'visible', timeout: 15000 })
        await settleFramesFn(page, 2)

        const { analysis: mobileAnalysis } = await withCdpTraceFn(
          cdp,
          page,
          'work_threads_mobile_viewport',
          async () => {
            await backBtn.click()
            await sidebarLoc.waitFor({ state: 'visible', timeout: 15000 })
            await mobileAnyRow.waitFor({ state: 'visible', timeout: 15000 })
            await settleFramesFn(page, 2)
            await scrollVirtualSidebarTo(page, targetMobileRow, { label: `mobile work-thread-row-${wt2Id}`, settleFramesFn })
            await targetMobileRow.click()
            await backBtn.waitFor({ state: 'visible', timeout: 15000 })
            await settleFramesFn(page, 2)
          },
        )
        if (overflow.scrollWidth > overflow.innerWidth) {
          mobileAnalysis.hazards.push({
            ruleId: 'runtime-mobile-horizontal-overflow',
            category: 'layout-stability',
            severity: 'error',
            scenario: 'work_threads_mobile_viewport',
            scrollWidth: overflow.scrollWidth,
            innerWidth: overflow.innerWidth,
            reason: `Mobile 390x844 /c/me/threads/${wt1Id} overflowed horizontally (scrollWidth=${overflow.scrollWidth}px > innerWidth=${overflow.innerWidth}px).`,
          })
        }
        scenarioTraces.push(mobileAnalysis)
      } finally {
        await page.setViewportSize({ width: 1440, height: 900 })
      }
    }
  } finally {
    await finishWorkingTurn()
    if (daemon) {
      await daemon.close()
      await waitForMachineStatus({
        fetchMachinesFn: () => apiRequest('GET', '/api/community/machines?view=list'),
        machineId: wt.workMachineId,
        expectedStatus: 'offline',
        timeoutMs: offlinePollTimeoutMs,
        intervalMs: offlinePollIntervalMs,
      }).catch(() => false)
    }
  }
}
